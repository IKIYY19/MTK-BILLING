"use strict";

/**
 * Real-time MikroTik WebSocket Monitoring Service
 *
 * This service does not generate simulated, mock, random, or placeholder metrics.
 * All monitoring payloads are collected from configured MikroTik RouterOS API
 * connections through realMonitoringService.
 *
 * If there are no configured routers, missing credentials, or unreachable routers,
 * the service reports explicit not_configured/offline/error states instead of
 * inventing data.
 */

const WebSocket = require("ws");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { JWT_SECRET } = require("../middleware/auth");
const logger = require("../utils/logger");
const realMonitoringService = require("./realMonitoringService");

class BandwidthWebSocketService {
  constructor() {
    this.wss = null;
    this.clients = new Map();
    this.history = [];
    this.latestData = null;
    this.collectionInterval = null;
    this.portsInterval = null;
    this.portSamples = new Map();
    this.isRunning = false;

    this.collectionIntervalMs = Number(
      process.env.MONITORING_WS_INTERVAL_MS || 5000,
    );
    this.historyLimit = Number(process.env.MONITORING_WS_HISTORY_LIMIT || 300);
    this.cpuWarningThreshold = Number(
      process.env.MONITORING_CPU_WARNING_THRESHOLD || 85,
    );
    this.memoryWarningThreshold = Number(
      process.env.MONITORING_MEMORY_WARNING_THRESHOLD || 85,
    );
  }

  initialize(server) {
    if (this.wss) {
      logger.warn("Bandwidth WebSocket service already initialized");
      return;
    }

    try {
      this.wss = new WebSocket.Server({
        server,
        path: "/ws-bandwidth",
        verifyClient: (info, done) => {
          try {
            const url = new URL(info.req.url || "/", "http://localhost");
            let token = url.searchParams.get("token");
            const protocols = info.req.headers["sec-websocket-protocol"];
            if (!token && protocols) {
              const parts = String(protocols).split(",").map((p) => p.trim());
              const idx = parts.findIndex((p) => p.toLowerCase() === "bearer");
              if (idx >= 0) {token = parts[idx + 1];}
            }
            if (!token) {return done(false, 401, "Unauthorized");}
            const decoded = jwt.verify(token, JWT_SECRET);
            if (!decoded.role || decoded.step) {
              return done(false, 403, "Forbidden");
            }
            info.req.wsUser = decoded;
            done(true);
          } catch {
            done(false, 401, "Unauthorized");
          }
        },
      });

      this.wss.on("connection", async (ws, req) => {
        const clientId = this.generateClientId();
        const user = req.wsUser;
        const clientInfo = {
          id: clientId,
          ws,
          ip: req.socket.remoteAddress,
          connectedAt: new Date(),
          subscriptions: new Set(),
          userId: user.id,
          tenantId: user.tenant_id || null,
          isSuperAdmin: user.role === "admin" && !user.tenant_id,
          allowedIds: null,
        };

        if (!clientInfo.isSuperAdmin && global.dbAvailable) {
          try {
            const result = await global.db.query(
              "SELECT id FROM mikrotik_connections WHERE tenant_id = $1",
              [clientInfo.tenantId || "00000000-0000-0000-0000-000000000001"],
            );
            clientInfo.allowedIds = new Set(result.rows.map((row) => row.id));
          } catch (error) {
            logger.warn("Could not scope WebSocket connections to tenant", {
              error: error.message,
            });
          }
        }

        this.clients.set(clientId, clientInfo);

        logger.info("Real monitoring WebSocket client connected", {
          clientId,
          ip: req.socket.remoteAddress,
        });

        this.sendInitialData(clientId);

        ws.on("message", (message) => {
          this.handleMessage(clientId, message);
        });

        ws.on("close", () => {
          this.clients.delete(clientId);
          logger.info("Real monitoring WebSocket client disconnected", {
            clientId,
          });
        });

        ws.on("error", (error) => {
          logger.error("Real monitoring WebSocket client error", {
            clientId,
            error: error.message,
          });
          this.clients.delete(clientId);
        });
      });

      this.startBandwidthCollection();
      this.startPortsCollection();

      logger.info("Real MikroTik bandwidth WebSocket service initialized", {
        path: "/ws-bandwidth",
        collectionIntervalMs: this.collectionIntervalMs,
      });
    } catch (error) {
      logger.error("Failed to initialize real monitoring WebSocket service", {
        error: error.message,
      });
    }
  }

  generateClientId() {
    if (typeof crypto.randomUUID === "function") {
      return `client_${crypto.randomUUID()}`;
    }

    return `client_${crypto.randomBytes(12).toString("hex")}`;
  }

  async handleMessage(clientId, message) {
    try {
      const data = JSON.parse(message);
      const client = this.clients.get(clientId);

      if (!client) {
        return;
      }

      switch (data.type) {
        case "subscribe":
          this.handleSubscription(
            clientId,
            Array.isArray(data.channels) ? data.channels : [],
            data.connection_id,
          );
          break;

        case "unsubscribe":
          this.handleUnsubscription(
            clientId,
            Array.isArray(data.channels) ? data.channels : [],
          );
          break;

        case "getHistoricalData":
          this.sendHistoricalData(clientId, data.timeRange);
          break;

        case "refresh":
          await this.collectBandwidthData({ forceBroadcast: true });
          break;

        default:
          logger.warn("Unknown real monitoring WebSocket message type", {
            type: data.type,
            clientId,
          });
      }
    } catch (error) {
      logger.error("Error handling real monitoring WebSocket message", {
        clientId,
        error: error.message,
      });
    }
  }

  handleSubscription(clientId, channels, connectionId) {
    const client = this.clients.get(clientId);

    if (!client) {
      return;
    }

    if (connectionId) {
      if (client.allowedIds && !client.allowedIds.has(connectionId)) {
        logger.warn("Rejected cross-tenant WebSocket port subscription", {
          clientId,
          connectionId,
        });
        return;
      }
      client.portConnectionId = connectionId;
    }

    channels.forEach((channel) => {
      client.subscriptions.add(channel);
    });

    logger.info("Real monitoring client subscribed", {
      clientId,
      channels,
    });

    if (this.latestData) {
      this.sendToClient(clientId, {
        type: "bandwidth_update",
        timestamp: this.latestData.timestamp,
        data: this.latestData.currentBandwidth,
        connections: this.latestData.connections,
        snapshots: this.latestData.snapshots,
        status: this.latestData.status,
        message: this.latestData.message || null,
      });
    }
  }

  handleUnsubscription(clientId, channels) {
    const client = this.clients.get(clientId);

    if (!client) {
      return;
    }

    channels.forEach((channel) => {
      client.subscriptions.delete(channel);
    });

    logger.info("Real monitoring client unsubscribed", {
      clientId,
      channels,
    });
  }

  async sendInitialData(clientId) {
    const client = this.clients.get(clientId);

    if (!client || client.ws.readyState !== WebSocket.OPEN) {
      return;
    }

    try {
      const data =
        this.latestData || (await realMonitoringService.collectAllSnapshots());
      this.latestData = data;

      this.sendToClient(clientId, {
        type: "initial_data",
        timestamp: data.timestamp,
        status: data.status,
        message: data.message || null,
        data: {
          currentBandwidth: data.currentBandwidth,
          activeConnections: {
            total: data.currentBandwidth?.activeConnections || 0,
            active: data.currentBandwidth?.activeConnections || 0,
            pppoe: data.currentBandwidth?.activePppoe || 0,
            hotspot: data.currentBandwidth?.activeHotspot || 0,
          },
          systemStatus: data.currentBandwidth?.systemStatus || null,
          connections: data.connections || [],
          snapshots: data.snapshots || [],
        },
      });
    } catch (error) {
      logger.error("Error sending real monitoring initial data", {
        clientId,
        error: error.message,
      });

      this.sendToClient(clientId, {
        type: "monitoring_error",
        timestamp: new Date().toISOString(),
        error: error.message,
      });
    }
  }

  sendHistoricalData(clientId, timeRange) {
    const client = this.clients.get(clientId);

    if (!client || client.ws.readyState !== WebSocket.OPEN) {
      return;
    }

    try {
      this.sendToClient(clientId, {
        type: "historical_data",
        timestamp: new Date().toISOString(),
        timeRange,
        data: this.getHistoricalBandwidthData(timeRange),
      });
    } catch (error) {
      logger.error("Error sending real monitoring historical data", {
        clientId,
        error: error.message,
      });
    }
  }

  startBandwidthCollection() {
    if (this.isRunning) {
      return;
    }

    this.isRunning = true;

    this.collectBandwidthData({ forceBroadcast: true }).catch((error) => {
      logger.error("Initial real monitoring collection failed", {
        error: error.message,
      });
    });

    this.collectionInterval = setInterval(() => {
      this.collectBandwidthData().catch((error) => {
        logger.error("Scheduled real monitoring collection failed", {
          error: error.message,
        });
      });
    }, this.collectionIntervalMs);

    logger.info("Real MikroTik bandwidth collection started", {
      intervalMs: this.collectionIntervalMs,
    });
  }

  stopBandwidthCollection() {
    if (this.collectionInterval) {
      clearInterval(this.collectionInterval);
      this.collectionInterval = null;
    }
    if (this.portsInterval) {
      clearInterval(this.portsInterval);
      this.portsInterval = null;
    }

    this.isRunning = false;

    logger.info("Real MikroTik bandwidth collection stopped");
  }

  async collectBandwidthData({ forceBroadcast = false } = {}) {
    const data = await realMonitoringService.collectAllSnapshots();

    this.latestData = data;
    this.appendHistory(data);

    const message = {
      type: "bandwidth_update",
      timestamp: data.timestamp,
      status: data.status,
      message: data.message || null,
      data: data.currentBandwidth,
      connections: data.connections || [],
      snapshots: data.snapshots || [],
    };

    if (forceBroadcast || this.hasSubscribers("bandwidth")) {
      this.broadcastToSubscribers("bandwidth", message);
    }

    this.checkRealAlerts(data);

    return data;
  }

  startPortsCollection() {
    if (this.portsInterval) {return;}
    this.portsInterval = setInterval(() => {
      this.collectPortsData().catch((error) => {
        logger.error("Real port collection failed", { error: error.message });
      });
    }, 1000);
  }

  async collectPortsData() {
    const subscribers = Array.from(this.clients.values()).filter(
      (client) => client.subscriptions.has("ports") && client.portConnectionId,
    );
    if (subscribers.length === 0) {return;}

    const manager = require("./routerConnectionManager");
    const connectionIds = Array.from(
      new Set(subscribers.map((client) => client.portConnectionId)),
    );

    for (const connectionId of connectionIds) {
      try {
        const rows = await manager.print(
          connectionId,
          "/interface",
          "name,disabled,running,rx-byte,tx-byte",
        );
        const now = Date.now();
        const previous = this.portSamples.get(connectionId);
        const elapsed = previous
          ? Math.max((now - previous.at) / 1000, 0.1)
          : 0;
        const previousByName = new Map(
          (previous?.ports || []).map((port) => [port.name, port]),
        );
        const ports = (Array.isArray(rows) ? rows : [])
          .filter((row) => /^(ether|sfp|bridge|vlan|pppoe|wireguard|sstp)/.test(row.name || ""))
          .map((row) => {
            const rx = Number(row["rx-byte"] || 0);
            const tx = Number(row["tx-byte"] || 0);
            const old = previousByName.get(row.name);
            return {
              name: row.name,
              disabled: String(row.disabled) === "true",
              running: String(row.running) === "true",
              rx_bytes: String(rx),
              tx_bytes: String(tx),
              rx_bps: old && elapsed
                ? (Math.max(0, rx - Number(old.rx_bytes || 0)) * 8) / elapsed
                : 0,
              tx_bps: old && elapsed
                ? (Math.max(0, tx - Number(old.tx_bytes || 0)) * 8) / elapsed
                : 0,
            };
          });

        this.portSamples.set(connectionId, { at: now, ports });
        const message = {
          type: "ports_update",
          timestamp: new Date().toISOString(),
          connection_id: connectionId,
          data: { ports, sample_seconds: elapsed || 1 },
        };
        subscribers
          .filter((client) => client.portConnectionId === connectionId)
          .forEach((client) => this.sendToClient(client.id, message));
      } catch (error) {
        logger.warn("Port stream sample failed", {
          connectionId,
          error: error.message,
        });
      }
    }
  }

  appendHistory(data) {
    this.history.push({
      timestamp: data.timestamp,
      status: data.status,
      currentBandwidth: data.currentBandwidth,
      connections: data.connections || [],
    });

    while (this.history.length > this.historyLimit) {
      this.history.shift();
    }
  }

  getHistoricalBandwidthData(timeRange) {
    const now = Date.now();
    let windowMs = 60 * 60 * 1000;

    switch (timeRange) {
      case "15m":
        windowMs = 15 * 60 * 1000;
        break;

      case "1h":
        windowMs = 60 * 60 * 1000;
        break;

      case "6h":
        windowMs = 6 * 60 * 60 * 1000;
        break;

      case "24h":
        windowMs = 24 * 60 * 60 * 1000;
        break;

      case "7d":
        windowMs = 7 * 24 * 60 * 60 * 1000;
        break;

      default:
        windowMs = 60 * 60 * 1000;
    }

    return this.history.filter((item) => {
      const timestamp = new Date(item.timestamp).getTime();
      return Number.isFinite(timestamp) && timestamp >= now - windowMs;
    });
  }

  hasSubscribers(channel) {
    for (const client of this.clients.values()) {
      if (
        client.subscriptions.has(channel) &&
        client.ws.readyState === WebSocket.OPEN
      ) {
        return true;
      }
    }

    return false;
  }

  scopeMessage(client, message) {
    if (!client?.allowedIds || !message || typeof message !== "object") {
      return message;
    }

    const filterList = (list) => Array.isArray(list)
      ? list.filter((item) => client.allowedIds.has(item?.id || item?.connection?.id))
      : list;

    const applyTo = (obj) => {
      if (!obj || typeof obj !== "object") {return obj;}
      const next = { ...obj };
      if (Array.isArray(next.snapshots)) {
        const filtered = filterList(next.snapshots);
        const aggregated = realMonitoringService.aggregateSnapshots(filtered);
        next.snapshots = aggregated.snapshots;
        next.connections = aggregated.connections;
        next.currentBandwidth = aggregated.currentBandwidth;
        next.status = aggregated.status;
        next.timestamp = aggregated.timestamp;
      } else if (Array.isArray(next.connections)) {
        next.connections = filterList(next.connections);
      }
      return next;
    };

    const scoped = applyTo(message);
    if (scoped.data && typeof scoped.data === "object") {
      scoped.data = applyTo(scoped.data);
    }
    return scoped;
  }

  sendToClient(clientId, message) {
    const client = this.clients.get(clientId);

    if (!client || client.ws.readyState !== WebSocket.OPEN) {
      return false;
    }

    try {
      client.ws.send(JSON.stringify(this.scopeMessage(client, message)));
      return true;
    } catch (error) {
      logger.error("Failed to send real monitoring WebSocket message", {
        clientId,
        error: error.message,
      });
      return false;
    }
  }

  broadcastToSubscribers(channel, message) {
    this.clients.forEach((client, clientId) => {
      if (!client.subscriptions.has(channel)) {
        return;
      }

      if (client.ws.readyState !== WebSocket.OPEN) {
        return;
      }

      try {
        client.ws.send(JSON.stringify(this.scopeMessage(client, message)));
      } catch (error) {
        logger.error("Error broadcasting real monitoring update", {
          clientId,
          channel,
          error: error.message,
        });
      }
    });
  }

  checkRealAlerts(data) {
    if (!data) {
      return;
    }

    if (data.status === "not_configured") {
      this.broadcastToSubscribers("alerts", {
        type: "alert",
        level: "info",
        message:
          data.message ||
          "No MikroTik connections configured for real monitoring",
        timestamp: data.timestamp || new Date().toISOString(),
        data: {
          status: data.status,
        },
      });
      return;
    }

    const snapshots = Array.isArray(data.snapshots) ? data.snapshots : [];

    snapshots.forEach((snapshot) => {
      const connectionName =
        snapshot.connection?.name ||
        snapshot.connection?.ip_address ||
        "Unknown router";

      if (snapshot.status !== "online") {
        this.broadcastToSubscribers("alerts", {
          type: "alert",
          level: "error",
          message: `${connectionName} is offline or unreachable${snapshot.error ? `: ${snapshot.error}` : ""}`,
          timestamp: snapshot.timestamp || new Date().toISOString(),
          data: {
            connection: snapshot.connection,
            status: snapshot.status,
            error: snapshot.error || null,
          },
        });
        return;
      }

      const cpuUsage = Number(snapshot.systemStatus?.cpuUsage || 0);
      const memoryUsage = Number(snapshot.systemStatus?.memoryUsage || 0);

      if (cpuUsage >= this.cpuWarningThreshold) {
        this.broadcastToSubscribers("alerts", {
          type: "alert",
          level: "warning",
          message: `${connectionName} CPU usage is ${cpuUsage.toFixed(1)}%`,
          timestamp: snapshot.timestamp || new Date().toISOString(),
          data: {
            connection: snapshot.connection,
            cpuUsage,
            threshold: this.cpuWarningThreshold,
          },
        });
      }

      if (memoryUsage >= this.memoryWarningThreshold) {
        this.broadcastToSubscribers("alerts", {
          type: "alert",
          level: "warning",
          message: `${connectionName} memory usage is ${memoryUsage.toFixed(1)}%`,
          timestamp: snapshot.timestamp || new Date().toISOString(),
          data: {
            connection: snapshot.connection,
            memoryUsage,
            threshold: this.memoryWarningThreshold,
          },
        });
      }

      const interfaces = Array.isArray(snapshot.interfaces)
        ? snapshot.interfaces
        : [];
      interfaces
        .filter((iface) => !iface.disabled && iface.status === "down")
        .forEach((iface) => {
          this.broadcastToSubscribers("alerts", {
            type: "alert",
            level: "warning",
            message: `${connectionName} interface ${iface.name} is down`,
            timestamp: snapshot.timestamp || new Date().toISOString(),
            data: {
              connection: snapshot.connection,
              interface: iface,
            },
          });
        });

      const customers = Array.isArray(snapshot.customerUsage)
        ? snapshot.customerUsage
        : [];
      customers
        .filter((customer) => customer.limit > 0 && customer.percentage >= 90)
        .forEach((customer) => {
          this.broadcastToSubscribers("alerts", {
            type: "alert",
            level: customer.percentage >= 98 ? "warning" : "info",
            message: `${customer.name} is at ${customer.percentage.toFixed(1)}% of data quota`,
            timestamp: snapshot.timestamp || new Date().toISOString(),
            data: {
              connection: snapshot.connection,
              customer,
            },
          });
        });
    });
  }

  getCurrentBandwidthData() {
    return (
      this.latestData?.currentBandwidth ||
      realMonitoringService.emptyBandwidth()
    );
  }

  getStats() {
    return {
      connectedClients: this.clients.size,
      isRunning: this.isRunning,
      dataPoints: this.history.length,
      latestStatus: this.latestData?.status || "unknown",
      latestTimestamp: this.latestData?.timestamp || null,
      collectionIntervalMs: this.collectionIntervalMs,
      mode: "real_mikrotik",
      dummyDataEnabled: false,
    };
  }
}

module.exports = new BandwidthWebSocketService();
