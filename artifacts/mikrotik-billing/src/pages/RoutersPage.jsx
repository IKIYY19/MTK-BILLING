import React, { useState, useEffect } from "react";
import axios from "axios";
import {
  Router, Copy, Check, Key, Terminal, Loader2, Shield, AlertCircle,
  Link2, Plug, Wifi, WifiOff, Activity, Server, Trash2, X,
  Globe, RefreshCw, Lock, Download, Power, Users, FileText, CheckCircle
} from "lucide-react";
import { useToastStore } from "../stores/toastStore";
import { getToken } from "../lib/auth";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { Button } from "../components/ui/button";
import { PageHeader } from "../components/PageHeader";

const API = import.meta.env.VITE_API_URL || "/api";
const getRealtimeOrigin = () => {
  const apiUrl = new URL(API, window.location.origin);
  const isLocalViteApiProxy = API === "/api" && window.location.port === "5173";
  const protocol = apiUrl.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${isLocalViteApiProxy ? "localhost:5000" : apiUrl.host}`;
};

const formatBps = (bps) => {
  const value = Number(bps) || 0;
  if (value >= 1000000) {return `${(value / 1000000).toFixed(1)} Mbps`;}
  if (value >= 1000) {return `${(value / 1000).toFixed(0)} kbps`;}
  return `${value.toFixed(0)} bps`;
};

const formatBytes = (bytes) => {
  const value = Number(bytes) || 0;
  if (value >= 1073741824) {return `${(value / 1073741824).toFixed(1)} GB`;}
  if (value >= 1048576) {return `${(value / 1048576).toFixed(1)} MB`;}
  if (value >= 1024) {return `${(value / 1024).toFixed(0)} KB`;}
  return `${value} B`;
};

const serverUrlError = (value) => {
  try {
    const parsed = new URL(value);
    if (!["http:", "https:"].includes(parsed.protocol)) {return "Use an HTTP or HTTPS server URL.";}
    if (["localhost", "127.0.0.1", "::1"].includes(parsed.hostname.toLowerCase())) {return "Set your LAN IP or public server URL above — the router cannot reach localhost.";}
    return "";
  } catch {
    return "Set a valid server URL above.";
  }
};

const TABS = [
  { id: "link", label: "Link Router", icon: Link2 },
  { id: "routers", label: "All Routers", icon: Server },
  { id: "firmware", label: "Firmware", icon: Download },
];

export default function RoutersPage() {
  const addToast = useToastStore((state) => state.addToast);
  const toast = {
    error: (msg) => addToast('error', msg, '', 4000),
    success: (msg) => addToast('success', msg, '', 4000),
    warning: (msg) => addToast('warning', msg, '', 4000),
    info: (msg) => addToast('info', msg, '', 4000),
  };
  const [activeTab, setActiveTab] = useState("routers");
  const [loading, setLoading] = useState(true);
  const [firmwareRouter, setFirmwareRouter] = useState("");
  const [firmware, setFirmware] = useState(null);
  const [firmwareBusy, setFirmwareBusy] = useState(false);
  const [downgradeVersion, setDowngradeVersion] = useState("");
  const [downgradeVersions, setDowngradeVersions] = useState([]);

  // Router list state
  const [routers, setRouters] = useState([]);
  const [routersLoading, setRoutersLoading] = useState(false);
  const [portModal, setPortModal] = useState(null);
  const [portLoading, setPortLoading] = useState(false);
  const [portStreamLive, setPortStreamLive] = useState(false);

  // Link wizard state
  const [apiKey, setApiKey] = useState(() => localStorage.getItem("router_link_api_key") || "");
  const [tenantSlug, setTenantSlug] = useState("");
  const [tenantId, setTenantId] = useState("");
  const [generating, setGenerating] = useState(false);
  const [copied, setCopied] = useState(false);
  const [appUrl, setAppUrl] = useState(() => import.meta.env.VITE_PUBLIC_APP_URL || localStorage.getItem("router_link_app_url") || window.location.origin);
  const [mgmtUser, setMgmtUser] = useState(() => localStorage.getItem("router_link_mgmt_user") || "admin");
  const [mgmtPass, setMgmtPass] = useState("");
  const [mgmtPort, setMgmtPort] = useState("8728");
  const [showCredentials, setShowCredentials] = useState(false);
  const [deleting, setDeleting] = useState(null);
  const [routerAction, setRouterAction] = useState(null);
  const [routerTools, setRouterTools] = useState(null);
  const [toolsLoading, setToolsLoading] = useState(false);
  const [diagModal, setDiagModal] = useState(null);
  const [fullSyncing, setFullSyncing] = useState(null);
  const [connectionStatus, setConnectionStatus] = useState(null);
  const [lastError, setLastError] = useState(null);
  const [watchAttempts, setWatchAttempts] = useState(0);
  const [watchRemaining, setWatchRemaining] = useState(0);
  const watchIntervalRef = React.useRef(null);
  const [vpnModal, setVpnModal] = useState(null);
  const [vpnCopied, setVpnCopied] = useState(false);
  const [vpnLoading, setVpnLoading] = useState(false);
  const [vpnAdminConfig, setVpnAdminConfig] = useState(null);
  const [vpnConfigBusy, setVpnConfigBusy] = useState(false);

  // ── Link to Billing modal state ──────────────────────────────────────────
  const [linkModal, setLinkModal] = useState(null); // { router }
  const [linkForm, setLinkForm] = useState({ username: "admin", password: "", port: "8728", connection_type: "api", test_ip: "" });
  const [linking, setLinking] = useState(false);
  const [linkError, setLinkError] = useState(null); // { message, rawError, testIp, testPort, code }
  const [linkSuccess, setLinkSuccess] = useState(null);
  const [linkPhase, setLinkPhase] = useState(""); // "testing" | "saving" | ""
  // ─────────────────────────────────────────────────────────────────────────

  // ── WireGuard link-wizard state ───────────────────────────────────────────
  const [linkMode, setLinkMode] = useState("direct"); // "direct" | "wireguard"
  const [wgForm, setWgForm] = useState({ routerName: "", apiPassword: "", apiPort: "8728" });
  const [wgGenerating, setWgGenerating] = useState(false);
  const [wgResult, setWgResult] = useState(null); // { script, tunnelIp, connectionId }
  const [wgCopied, setWgCopied] = useState(false);
  const [wgError, setWgError] = useState(null);
  // ─────────────────────────────────────────────────────────────────────────

  // ── CGNAT WireGuard tunnel state ───────────────────────────────────────────
  const [tunnelServer, setTunnelServer] = useState(null); // /status payload
  const [tunnels, setTunnels] = useState([]);             // list of active tunnels
  const [tunnelsLoading, setTunnelsLoading] = useState(false);
  const [tunnelBusy, setTunnelBusy] = useState(null);     // connectionId being created/removed
  const [syncingHealth, setSyncingHealth] = useState(false);
  const [scriptModal, setScriptModal] = useState(null);   // { title, script }
  const [scriptCopied, setScriptCopied] = useState(false);
  // ─────────────────────────────────────────────────────────────────────────

  useEffect(() => { fetchTenant(); return () => stopWatching(); }, []);

  // Load tunnel data when WireGuard mode is selected
  useEffect(() => {
    if (linkMode === "wireguard") { fetchTunnels(); }
  }, [linkMode]);

  const fetchTunnels = async () => {
    setTunnelsLoading(true);
    try {
      const { data } = await axios.get(`${API}/cgnat-tunnel/status`);
      setTunnelServer(data);
      setTunnels(data.tunnels || []);
    } catch (e) {
      toast.error(e.response?.data?.error || "Could not load tunnel status");
    } finally { setTunnelsLoading(false); }
  };

  // ── Firmware management ──────────────────────────────────────────────────
  const loadFirmware = async (id) => {
    if (!id) { return; }
    setFirmwareBusy(true);
    try {
      const { data } = await axios.get(`${API}/mikrotik/${id}/firmware`);
      setFirmware(data);
      axios.get(`${API}/mikrotik/${id}/firmware/versions`)
        .then(({ data: versions }) => {
          setDowngradeVersions(versions.versions || []);
          setDowngradeVersion((versions.versions || [])[0]?.version || "");
        })
        .catch(() => setDowngradeVersions([]));
    } catch (e) {
      toast.error(e.response?.data?.error || "Could not read firmware info");
    } finally { setFirmwareBusy(false); }
  };

  const firmwareAction = async (action, body = {}, confirmText = "") => {
    if (!firmwareRouter) { toast.error("Select a router first"); return; }
    if (confirmText && !window.confirm(confirmText)) { return; }
    setFirmwareBusy(true);
    try {
      const { data } = await axios.post(`${API}/mikrotik/${firmwareRouter}/firmware/${action}`, body);
      toast.success(data.message || "Firmware action started");
      if (data.rebooting) {
        toast.warning("Router is rebooting — wait about a minute before checking again");
      } else {
        await loadFirmware(firmwareRouter);
      }
    } catch (e) {
      toast.error(e.response?.data?.error || e.message || "Firmware action failed");
    } finally { setFirmwareBusy(false); }
  };

  const createTunnel = async (connectionId, routerName) => {
    if (!connectionId) { toast.error("Link this router to billing first"); return; }
    setTunnelBusy(connectionId);
    try {
      const { data } = await axios.post(`${API}/cgnat-tunnel/create`, { connectionId });
      if (data.success === false) { throw new Error(data.error || "Create failed"); }
      toast.success(`Tunnel created for ${routerName || "router"}`);
      setScriptModal({
        title: `Apply on ${routerName || "router"} (RouterOS terminal)`,
        script: data.mikrotikScript || "",
        hint: data.hint,
      });
      fetchTunnels();
    } catch (e) {
      toast.error(e.response?.data?.error || e.message || "Tunnel create failed");
    } finally { setTunnelBusy(null); }
  };

  const removeTunnel = async (connectionId, routerName) => {
    if (!confirm(`Remove the WireGuard tunnel for "${routerName || "this router"}"? The router will be unreachable until reconfigured.`)) { return; }
    setTunnelBusy(connectionId);
    try {
      await axios.delete(`${API}/cgnat-tunnel/${connectionId}`);
      toast.success("Tunnel removed");
      fetchTunnels();
    } catch (e) {
      toast.error(e.response?.data?.error || "Remove failed");
    } finally { setTunnelBusy(null); }
  };

  const viewTunnelScript = async (connectionId, routerName) => {
    setTunnelBusy(connectionId);
    try {
      const { data } = await axios.get(`${API}/cgnat-tunnel/${connectionId}/mikrotik-script`);
      setScriptModal({ title: `Tunnel script — ${routerName || "router"}`, script: data.script || "" });
    } catch (e) {
      toast.error(e.response?.data?.error || "Could not load script");
    } finally { setTunnelBusy(null); }
  };

  const viewServerSetupScript = async () => {
    try {
      const { data } = await axios.get(`${API}/cgnat-tunnel/scripts/server-setup`, { responseType: "text" });
      setScriptModal({ title: "Billing server WireGuard setup (run on your VPS)", script: typeof data === "string" ? data : "" });
    } catch (e) {
      toast.error("Could not load server setup script");
    }
  };

  const syncTunnelHealth = async () => {
    setSyncingHealth(true);
    try {
      const { data } = await axios.post(`${API}/cgnat-tunnel/health/sync`);
      if (!data.wgAvailable) {
        toast.error("WireGuard not detected on the server. Run the server setup script first.");
      } else {
        toast.success(`Synced ${data.checked} tunnel(s) — ${data.onlineCount} online`);
      }
      fetchTunnels();
    } catch (e) {
      toast.error(e.response?.data?.error || "Health sync failed");
    } finally { setSyncingHealth(false); }
  };

  const copyScript = async () => {
    if (!scriptModal?.script) { return; }
    try { await navigator.clipboard.writeText(scriptModal.script); setScriptCopied(true); setTimeout(() => setScriptCopied(false), 2000); } catch { /* ignore */ }
  };

  const fetchTenant = async () => {
    try {
      const token = getToken();
      const { data } = await axios.get(`${API}/tenants/current`, { headers: { Authorization: `Bearer ${token}` } });
      setTenantId(data.id);
      setTenantSlug(data.slug || data.name?.toLowerCase().replace(/\s+/g, "-") || "");
      const storedKey = localStorage.getItem("router_link_api_key");
      const tenantKey = data.settings?.api_key;
      const activeKey = tenantKey || storedKey || "";
      if (activeKey && activeKey !== apiKey) {
        setApiKey(activeKey);
        localStorage.setItem("router_link_api_key", activeKey);
      }
    } catch (e) {
      const storedKey = localStorage.getItem("router_link_api_key");
      if (storedKey && !apiKey) { setApiKey(storedKey); }
    } finally { setLoading(false); }
  };

  const fetchRouters = async () => {
    if (!tenantSlug) { return; }
    setRoutersLoading(true);
    try {
      const { data } = await axios.get(`${API}/router/v1/${tenantSlug}/routers`);
      setRouters(data.routers || []);
    } catch (e) { /* silent */ } finally { setRoutersLoading(false); }
  };

  useEffect(() => { if (tenantSlug) { fetchRouters(); const i = setInterval(fetchRouters, 15000); return () => clearInterval(i); } }, [tenantSlug]);

  const deleteRouter = async (routerId, routerName) => {
    if (!confirm(`Delete "${routerName}"? This removes the router and its API connection permanently.`)) { return; }
    setDeleting(routerId);
    try {
      await axios.delete(`${API}/router/v1/${tenantSlug}/routers/${routerId}`);
      toast.success("Router deleted");
      fetchRouters();
    } catch (e) {
      toast.error(e.response?.data?.error || "Delete failed");
    } finally { setDeleting(null); }
  };

  const runFullSync = async (router) => {
    if (!window.confirm(`Push all subscriptions, payment wall and RADIUS users to "${router.name}"?`)) { return; }
    setFullSyncing(router.id);
    try {
      const { data } = await axios.post(`${API}/mikrotik/${router.id}/full-sync`);
      if (data.success) {
        toast.success(`Full sync complete — ${data.synced} subscription(s)`);
      } else {
        toast.error('Full sync had errors', (data.failed || []).join('; '));
      }
    } catch (e) {
      toast.error('Full sync failed', e.response?.data?.error || e.message);
    } finally { setFullSyncing(null); }
  };

  const fetchDiag = async (router, tab) => {
    try {
      const { data } = await axios.get(`${API}/mikrotik/${router.id}/${tab}`);
      setDiagModal((prev) => prev ? { ...prev, data } : prev);
    } catch (e) {
      toast.error(e.response?.data?.error || `Could not load ${tab}`);
    }
  };

  const openDiag = (router, tab = 'health') => {
    setDiagModal({ router, tab, data: null });
    fetchDiag(router, tab);
  };

  const fetchRouterLogs = async (router) => {
    setToolsLoading(true);
    try {
      const { data } = await axios.get(`${API}/mikrotik/${router.id}/logs?limit=200`);
      setRouterTools((prev) => prev ? { ...prev, data: data?.logs || [] } : prev);
    } catch (e) {
      toast.error(e.response?.data?.error || "Could not read router logs");
    } finally { setToolsLoading(false); }
  };

  const openRouterLogs = async (router) => {
    setRouterTools({ router, type: "logs", data: [] });
    await fetchRouterLogs(router);
  };

  const fetchSessions = async (router) => {
    setToolsLoading(true);
    try {
      const { data } = await axios.get(`${API}/mikrotik/${router.id}/sessions`);
      setRouterTools((prev) => prev ? { ...prev, data: data?.sessions || [] } : prev);
    } catch (e) {
      toast.error(e.response?.data?.error || "Could not read sessions");
    } finally { setToolsLoading(false); }
  };

  const openSessions = async (router) => {
    setRouterTools({ router, type: "sessions", data: [] });
    await fetchSessions(router);
  };

  const disconnectSession = async (router, username) => {
    try {
      await axios.post(`${API}/mikrotik/${router.id}/session/${encodeURIComponent(username)}/disconnect`);
      toast.success(`${username} disconnected`);
      await fetchSessions(router);
    } catch (e) {
      toast.error(e.response?.data?.error || "Disconnect failed");
    }
  };

  const restartPppoe = async (router) => {
    if (!confirm(`Disconnect all PPPoE sessions on "${router.name}"? Customers will redial automatically.`)) { return; }
    setRouterAction(router.id);
    try {
      const { data } = await axios.post(`${API}/mikrotik/${router.id}/restart-pppoe`);
      toast.success(data?.message || "PPPoE sessions restarted");
    } catch (e) {
      toast.error(e.response?.data?.error || "Restart failed");
    } finally { setRouterAction(null); }
  };

  const rebootRouter = async (router) => {
    if (!confirm(`Reboot "${router.name}" now? All customers will go offline until it comes back.`)) { return; }
    setRouterAction(router.id);
    try {
      await axios.post(`${API}/mikrotik/${router.id}/reboot`);
      toast.success("Reboot command sent");
    } catch (e) {
      // The API connection drops during reboot; treat that as success.
      toast.success("Reboot command sent");
    } finally { setRouterAction(null); }
  };

  const openPortModal = async (router, silent = false) => {
    if (!silent) {
      setPortModal({ router });
      setPortLoading(true);
    }
    if (!router.linked_mikrotik_connection_id) {
      setPortModal({ router, error: 'Link this router to billing first to inspect its ports.' });
      setPortLoading(false);
      return;
    }
    try {
      const token = getToken();
      const { data } = await axios.get(
        `${API}/monitoring/router-ports/${router.linked_mikrotik_connection_id}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      const fetchedAt = Date.now();
      setPortModal((previous) => {
        const oldPorts = previous?.data?.ports || [];
        const previousByName = new Map(oldPorts.map((port) => [port.name, port]));
        const elapsed = previous?.fetchedAt
          ? Math.max((fetchedAt - previous.fetchedAt) / 1000, 0.1)
          : 0;
        const hasServerRates = (data.ports || []).some(
          (port) => typeof port.rx_bps === 'number',
        );
        const ports = (data.ports || []).map((port) => {
          if (hasServerRates) {return port;}
          const old = previousByName.get(port.name);
          if (!old || !elapsed) {
            return { ...port, rx_bps: 0, tx_bps: 0 };
          }
          const rx = Math.max(0, Number(port.rx_bytes || 0) - Number(old.rx_bytes || 0));
          const tx = Math.max(0, Number(port.tx_bytes || 0) - Number(old.tx_bytes || 0));
          return {
            ...port,
            rx_bps: (rx * 8) / elapsed,
            tx_bps: (tx * 8) / elapsed,
          };
        });
        return { router, data: { ...data, ports }, fetchedAt };
      });
    } catch (e) {
      if (!silent) {
        setPortModal({ router, error: e.response?.data?.error || 'Could not read router ports.' });
      }
    } finally {
      if (!silent) {setPortLoading(false);}
    }
  };

  const openVpnModal = async (router, slug) => {
    setVpnModal({ router, slug });
    setVpnCopied(false);
    setVpnAdminConfig(null);
    setVpnLoading(true);
    try {
      const [settingsRes, tunnelRes] = await Promise.all([
        axios.get(`${API}/settings`).catch(() => ({ data: {} })),
        axios.get(`${API}/cgnat-tunnel/status`).catch(() => ({ data: {} })),
      ]);
      const tunnels = tunnelRes.data?.tunnels || [];
      const tunnel = tunnels.find((item) =>
        item.connection_id === router.id || item.connectionId === router.id ||
        item.router_id === router.id || item.id === router.id);
      setVpnModal({
        router,
        slug,
        noServer: !settingsRes.data?.vpn_server_address,
        tunnel: tunnel || null,
        serverEndpoint: tunnelRes.data?.serverEndpoint || "",
      });
    } catch (e) {
      setVpnModal({ router, slug, noServer: true });
    } finally { setVpnLoading(false); }
  };

  const generateVpnAdminConfig = async () => {
    if (!vpnModal?.router?.id) {return;}
    setVpnConfigBusy(true);
    try {
      const { data } = await axios.post(`${API}/cgnat-tunnel/${vpnModal.router.id}/admin-config`, {});
      setVpnAdminConfig(data);
      toast.success("WireGuard config generated");
    } catch (e) {
      toast.error(e.response?.data?.error || e.message || "Could not generate WireGuard config");
    } finally { setVpnConfigBusy(false); }
  };

  const downloadVpnConfig = () => {
    if (!vpnAdminConfig?.config) {return;}
    const blob = new Blob([vpnAdminConfig.config], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${vpnModal.interfaceName || "wg-billing"}-${vpnModal.router?.name || "router"}.conf`.replace(/[^\w.-]+/g, "-");
    link.click();
    URL.revokeObjectURL(url);
  };

  const vpnUrlError = serverUrlError(appUrl);

  const getVpnCommand = () => {
    if (!vpnModal || vpnUrlError) { return ""; }
    const { slug } = vpnModal;
    const mode = appUrl.startsWith("https") ? "https" : "http";
    const certFlag = appUrl.startsWith("https") ? " check-certificate=no" : "";
    const token = getToken();
    return `/tool fetch url="${appUrl}/api/router/v1/${slug}/scripts/vpn" http-header-field="Authorization: Bearer ${token || 'YOUR_API_KEY'}" dst-path="vpn.rsc" mode=${mode}${certFlag}; :delay 2s; /import file-name="vpn.rsc"; :delay 1s; /file remove "vpn.rsc"`;
  };

  const copyVpnCmd = () => {
    navigator.clipboard.writeText(getVpnCommand());
    setVpnCopied(true);
    setTimeout(() => setVpnCopied(false), 3000);
  };

  // Watch session
  const startWatching = async () => {
    if (!tenantSlug) { return; }
    stopWatching();
    try {
      const { data } = await axios.post(`${API}/router/v1/${tenantSlug}/watch/start`);
      setConnectionStatus({ connected: false, status: "watching", message: "Watch session started" });
      setWatchAttempts(0); setLastError(null);
      const poll = async () => {
        try {
          const { data: pollData } = await axios.get(`${API}/router/v1/${tenantSlug}/watch/${data.sessionId}`);
          setWatchAttempts((c) => c + 1);
          if (pollData.found) {
            stopWatching();
            setConnectionStatus({ connected: true, status: "online", router: pollData.router, message: pollData.message });
            fetchRouters();
            toast.success(pollData.message);
          } else if (pollData.expired) {
            stopWatching();
            setConnectionStatus({ connected: false, status: "timeout", message: pollData.message });
          } else { setWatchRemaining(Math.max(0, 600 - (pollData.elapsed || 0))); }
        } catch (e) {
          console.warn("Poll status failed:", e);
        }
      };
      poll();
      watchIntervalRef.current = setInterval(poll, 3000);
    } catch (e) { setLastError("Failed to start watch: " + (e.response?.data?.error || e.message)); }
  };
  const stopWatching = () => { if (watchIntervalRef.current) { clearInterval(watchIntervalRef.current); watchIntervalRef.current = null; } };

  useEffect(() => {
    if (!portModal?.router?.linked_mikrotik_connection_id || portModal.error || portStreamLive) {return undefined;}
    const timer = setInterval(() => openPortModal(portModal.router, true), 3000);
    return () => clearInterval(timer);
  }, [portModal?.router?.id, portModal?.error, portStreamLive]);

  useEffect(() => {
    const connectionId = portModal?.router?.linked_mikrotik_connection_id;
    if (!connectionId || portModal.error) {return undefined;}
    let socket;
    try {
      socket = new WebSocket(`${getRealtimeOrigin()}/ws-bandwidth?token=${encodeURIComponent(getToken() || "")}`);
      socket.onopen = () => {
        socket.send(JSON.stringify({
          type: "subscribe",
          channels: ["ports"],
          connection_id: connectionId,
        }));
        setPortStreamLive(true);
      };
      socket.onmessage = (event) => {
        try {
          const message = JSON.parse(event.data);
          if (message.type !== "ports_update" || message.connection_id !== connectionId) {return;}
          setPortModal((previous) =>
            previous?.data
              ? {
                  ...previous,
                  data: { ...previous.data, ports: message.data.ports },
                  streamTimestamp: message.timestamp,
                }
              : previous,
          );
        } catch {}
      };
      socket.onclose = () => setPortStreamLive(false);
      socket.onerror = () => setPortStreamLive(false);
    } catch {
      setPortStreamLive(false);
    }
    return () => {
      if (socket) {socket.close();}
      setPortStreamLive(false);
    };
  }, [portModal?.router?.id, portModal?.error]);

  useEffect(() => { if (tenantSlug && apiKey) { startWatching(); } }, [tenantSlug, apiKey]);

  const generateKey = async () => {
    setGenerating(true);
    try {
      const token = getToken();
      const { data } = await axios.put(
        `${API}/tenants/${tenantId}/api-key`,
        { api_key: "generate" },
        { headers: { Authorization: `Bearer ${token}` } },
      );
      setApiKey(data.api_key);
      localStorage.setItem("router_link_api_key", data.api_key);
      toast.success("API key generated");
    } catch (e) { toast.error("Failed to generate key"); } finally { setGenerating(false); }
  };

  const buildCommand = () => {
    const mode = appUrl.startsWith("https") ? "https" : "http";
    const certFlag = appUrl.startsWith("https") ? " check-certificate=no" : "";
    const slugPath = tenantSlug ? `/v1/${tenantSlug}/install` : "/v1/scripts/install";
    let prefix = "";
    if (mgmtUser && mgmtPass) { prefix = `:global ztpMgmtUser "${mgmtUser}"; :global ztpMgmtPass "${mgmtPass}"; `; }
    return `${prefix}/tool fetch url="${appUrl}/api/router${slugPath}" http-header-field="Authorization: Bearer ${apiKey}" dst-path=install.rsc mode=${mode}${certFlag}; :delay 4s; /import file-name=install.rsc; :delay 1s; /file remove install.rsc`;
  };

  const generateWgScript = async () => {
    if (!wgForm.routerName.trim()) { setWgError("Enter a router name"); return; }
    if (!wgForm.apiPassword.trim()) { setWgError("Enter an API password"); return; }
    if (!apiKey) { setWgError("Generate an API key first (above)"); return; }
    setWgGenerating(true);
    setWgError(null);
    setWgResult(null);
    try {
      const token = getToken();
      const { data } = await axios.post(
        `${API}/cgnat-tunnel/new-router-script`,
        {
          routerName: wgForm.routerName.trim(),
          apiPassword: wgForm.apiPassword,
          apiPort: parseInt(wgForm.apiPort, 10) || 8728,
          serverUrl: appUrl,
          tenantSlug,
          enrollApiKey: apiKey,
        },
        { headers: { Authorization: `Bearer ${token}` } },
      );
      setWgResult({ script: data.script, tunnelIp: data.tunnelIp, connectionId: data.connectionId });
    } catch (e) {
      setWgError(e.response?.data?.error || e.message || "Failed to generate script");
    } finally { setWgGenerating(false); }
  };

  // ── Link to Billing handlers ─────────────────────────────────────────────
  const openLinkModal = (router) => {
    setLinkModal({ router });
    setLinkForm({
      username: router.mgmt_username || "admin",
      password: "",
      port: String(router.mgmt_port || 8728),
      connection_type: "api",
      test_ip: router.ip_address || "",
    });
    setLinkError("");
    setLinkSuccess(null);
  };

  const closeLinkModal = () => {
    setLinkModal(null);
    setLinkError(null);
    setLinkSuccess(null);
    setLinkPhase("");
  };

  const handleLinkToBilling = async (e) => {
    e.preventDefault();
    if (!linkModal) { return; }
    setLinking(true);
    setLinkError(null);
    setLinkSuccess(null);
    setLinkPhase("testing");

    try {
      const token = getToken();
      // Phase indication: the backend tests the real connection first
      const { data } = await axios.post(
        `${API}/router/v1/${tenantSlug}/routers/${linkModal.router.id}/link-billing`,
        {
          username: linkForm.username,
          password: linkForm.password,
          port: parseInt(linkForm.port, 10) || 8728,
          connection_type: linkForm.connection_type,
          test_ip: linkForm.test_ip?.trim() || undefined,
        },
        { headers: { Authorization: `Bearer ${token}` } },
      );

      setLinkPhase("");
      setLinkSuccess({
        connection_id: data.connection_id,
        subscriptions_synced: data.subscriptions_synced || 0,
        test_ip: data.test_ip,
      });

      toast.success(
        `Router "${data.name}" linked to billing`,
        data.subscriptions_synced > 0
          ? `${data.subscriptions_synced} subscription(s) synced to MikroTik`
          : "Connection verified and router linked",
      );

      await fetchRouters();
    } catch (err) {
      setLinkPhase("");
      const resp = err.response?.data || {};
      setLinkError({
        message: resp.error || err.message || "Link failed",
        rawError: resp.raw_error || null,
        testIp: resp.test_ip || linkModal.router.ip_address,
        testPort: resp.test_port || linkForm.port,
        code: resp.code || null,
      });
    } finally {
      setLinking(false);
    }
  };
  // ─────────────────────────────────────────────────────────────────────────

  if (loading) { return <div className="flex items-center justify-center h-64"><Loader2 className="w-8 h-8 animate-spin text-zinc-400" /></div>; }

  const isLinked = connectionStatus?.connected && connectionStatus?.router?.has_connection;
  const isOnline = connectionStatus?.router?.is_online !== false;

  const getRouterStatus = (r) => {
    if (r.is_online) { return { color: 'green', label: 'ONLINE', Icon: Wifi, dotClass: 'bg-green-500 shadow-lg shadow-green-500/30', badgeClass: 'bg-green-500/10 text-green-400' }; }
    if (r.is_reporting && r.linked_mikrotik_connection_id) { return { color: 'amber', label: 'RADIUS', Icon: Shield, dotClass: 'bg-amber-500 shadow-lg shadow-amber-500/30', badgeClass: 'bg-amber-500/10 text-amber-400' }; }
    if (r.is_reporting) { return { color: 'slate', label: 'HEARTBEAT', Icon: Activity, dotClass: 'bg-slate-500', badgeClass: 'bg-slate-500/10 text-slate-400' }; }
    return { color: 'red', label: 'OFFLINE', Icon: WifiOff, dotClass: 'bg-red-500', badgeClass: 'bg-red-500/10 text-red-400' };
  };

  return (
    <div className="ui-page max-w-5xl">
      <PageHeader
        icon={Router}
        title="Routers"
        subtitle="Link, manage, and monitor your MikroTik routers"
      />

      {/* Tabs */}
      <div className="flex gap-1 bg-zinc-900/60 border border-zinc-800/50 rounded-xl p-1">
        {TABS.map((tab) => (
          <button key={tab.id} onClick={() => setActiveTab(tab.id)}
            className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all flex-1 justify-center ${activeTab === tab.id ? "bg-blue-500/10 text-blue-400" : "text-zinc-500 hover:text-zinc-300"}`}>
            <tab.icon className="w-4 h-4" /> {tab.label}
          </button>
        ))}
      </div>

      {/* FIRMWARE TAB */}
      {activeTab === "firmware" && (
        <div className="space-y-4">
          <Card className="bg-zinc-900/60 border-zinc-800/50">
            <CardHeader>
              <CardTitle className="text-white flex items-center gap-2">
                <Download className="w-4 h-4" /> MikroTik Firmware
              </CardTitle>
              <CardDescription className="text-zinc-500">
                Check, update, or downgrade RouterOS firmware. Firmware changes reboot the router — all clients will briefly disconnect.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex flex-wrap gap-3 items-center">
                <select
                  value={firmwareRouter}
                  onChange={(e) => { setFirmwareRouter(e.target.value); setFirmware(null); loadFirmware(e.target.value); }}
                  className="bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white"
                >
                  <option value="">Select a router…</option>
                  {routers.filter(r => r.linked_mikrotik_connection_id).map(r => (
                    <option key={r.id} value={r.linked_mikrotik_connection_id}>{r.name || r.identity || r.ip_address}</option>
                  ))}
                </select>
                <Button variant="outline" onClick={() => loadFirmware(firmwareRouter)} disabled={!firmwareRouter || firmwareBusy} className="gap-2">
                  <RefreshCw className={`w-4 h-4 ${firmwareBusy ? "animate-spin" : ""}`} /> Refresh
                </Button>
                <Button variant="outline" onClick={() => firmwareAction("check", {}, "Check for a newer RouterOS version?")} disabled={!firmwareRouter || firmwareBusy} className="gap-2">
                  <Activity className="w-4 h-4" /> Check for updates
                </Button>
              </div>

              {firmware && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="bg-zinc-800/50 rounded-lg p-3">
                    <p className="text-xs text-zinc-500">Installed RouterOS</p>
                    <p className="text-lg font-bold text-white">{firmware.resource?.version || firmware.update?.["installed-version"] || "—"}</p>
                    <p className="text-xs text-zinc-500">{firmware.resource?.["board-name"] || ""} · {firmware.resource?.model || ""}</p>
                  </div>
                  <div className="bg-zinc-800/50 rounded-lg p-3">
                    <p className="text-xs text-zinc-500">Latest available</p>
                    <p className="text-lg font-bold text-emerald-400">{firmware.update?.["latest-version"] || "—"}</p>
                    <p className="text-xs text-zinc-500">{firmware.update?.status || "Run check to refresh"}</p>
                  </div>
                  <div className="bg-zinc-800/50 rounded-lg p-3">
                    <p className="text-xs text-zinc-500">RouterBOOT</p>
                    <p className="text-lg font-bold text-white">{firmware.routerboard?.["current-firmware"] || "—"}</p>
                    <p className="text-xs text-zinc-500">{firmware.routerboard?.["upgrade-firmware"] || ""}</p>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap gap-3 items-end pt-2 border-t border-zinc-800">
                <Button
                  onClick={() => firmwareAction("update", {}, "Install the latest RouterOS version and reboot the router? All clients will disconnect briefly.")}
                  disabled={!firmwareRouter || firmwareBusy}
                  className="gap-2 bg-blue-600 hover:bg-blue-500"
                >
                  <Download className="w-4 h-4" /> Update to latest
                </Button>
                <div className="flex gap-2 items-center">
                  <select
                    value={downgradeVersion}
                    onChange={(e) => setDowngradeVersion(e.target.value)}
                    className="bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-white"
                  >
                    <option value="">Select lower version…</option>
                    {downgradeVersions.map((v) => (
                      <option key={v.version} value={v.version}>RouterOS {v.version}</option>
                    ))}
                  </select>
                  <Button
                    variant="outline"
                    onClick={() => firmwareAction("downgrade", { version: downgradeVersion }, `Downgrade RouterOS to ${downgradeVersion} and reboot? Downgrades below the factory version are blocked by MikroTik.`)}
                    disabled={!firmwareRouter || firmwareBusy || !downgradeVersion}
                    className="gap-2"
                  >
                    Downgrade
                  </Button>
                </div>
                <Button
                  variant="outline"
                  onClick={() => firmwareAction("routerboot-upgrade", {}, "Upgrade RouterBOOT firmware? A reboot is required to apply it.")}
                  disabled={!firmwareRouter || firmwareBusy}
                  className="gap-2"
                >
                  <Shield className="w-4 h-4" /> Upgrade RouterBOOT
                </Button>
              </div>

              <div className="flex items-start gap-2 text-xs text-amber-400/80 bg-amber-500/10 border border-amber-500/20 rounded-lg p-3">
                <AlertCircle className="w-4 h-4 shrink-0 mt-px" />
                <span>Firmware changes carry a risk of downtime. Make sure you have physical access or a backup connection before updating or downgrading a remote router.</span>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {/* ALL ROUTERS TAB */}
      {activeTab === "routers" && (
        <div className="space-y-4">
          {/* Stats bar */}
          <div className="grid grid-cols-4 gap-3">
            <Card className="bg-zinc-900/60 border-zinc-800/50">
              <CardContent className="p-4 flex items-center gap-3">
                <div className="w-2 h-2 rounded-full bg-green-500" />
                <div><p className="text-2xl font-bold text-white">{routers.filter(r => r.is_online).length}</p><p className="text-xs text-zinc-500">Online</p></div>
              </CardContent>
            </Card>
            <Card className="bg-zinc-900/60 border-zinc-800/50">
              <CardContent className="p-4 flex items-center gap-3">
                <div className="w-2 h-2 rounded-full bg-amber-500" />
                <div><p className="text-2xl font-bold text-white">{routers.filter(r => r.is_reporting && !r.is_online).length}</p><p className="text-xs text-zinc-500">Reporting</p></div>
              </CardContent>
            </Card>
            <Card className="bg-zinc-900/60 border-zinc-800/50">
              <CardContent className="p-4 flex items-center gap-3">
                <div className="w-2 h-2 rounded-full bg-red-500" />
                <div><p className="text-2xl font-bold text-white">{routers.filter(r => !r.is_online && !r.is_reporting).length}</p><p className="text-xs text-zinc-500">Offline</p></div>
              </CardContent>
            </Card>
            <Card className="bg-zinc-900/60 border-zinc-800/50">
              <CardContent className="p-4 flex items-center gap-3">
                <div className="w-2 h-2 rounded-full bg-slate-500" />
                <div><p className="text-2xl font-bold text-white">{routers.filter(r => !r.linked_mikrotik_connection_id).length}</p><p className="text-xs text-zinc-500">Unmanaged</p></div>
              </CardContent>
            </Card>
          </div>

          {routers.length === 0 ? (
            <Card className="bg-zinc-900/60 border-zinc-800/50">
              <CardContent className="p-8 text-center">
                <Router className="w-12 h-12 text-zinc-700 mx-auto mb-3" />
                <p className="text-zinc-400 font-medium">No routers yet</p>
                <p className="text-zinc-600 text-sm mt-1 mb-4">Link your first MikroTik router to get started</p>
                <Button onClick={() => setActiveTab("link")} className="gap-2"><Link2 className="w-4 h-4" /> Link a Router</Button>
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-3">
              {routers.map((r) => {
                const status = getRouterStatus(r);
                const isManaged = !!r.linked_mikrotik_connection_id;
                return (
                  <Card key={r.id} className={`bg-zinc-900/60 overflow-hidden transition-all ${!isManaged ? 'border-amber-500/25' : 'border-zinc-800/50'}`}>
                    <CardContent className="p-4">
                      <div className="flex items-start justify-between gap-3">
                        {/* Status dot + name + badges */}
                        <div className="flex items-center gap-3 min-w-0 flex-1">
                          <div className={`w-3 h-3 rounded-full shrink-0 ${status.dotClass}`} />
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <p className="text-sm font-semibold text-white truncate">{r.name || r.identity || 'Unknown'}</p>
                              <span className={`text-xs px-2 py-0.5 rounded-full shrink-0 ${status.badgeClass}`}>
                                <status.Icon className="w-3 h-3 inline mr-1" />{status.label}
                              </span>
                              <span className={`text-xs px-2 py-0.5 rounded-full shrink-0 ${isManaged ? 'bg-blue-500/10 text-blue-400' : 'bg-amber-500/15 text-amber-400'}`}>
                                {isManaged ? '✓ managed' : '⚠ unmanaged'}
                              </span>
                            </div>
                            <div className="flex flex-wrap gap-x-4 gap-y-0.5 mt-1 text-xs text-zinc-500">
                              {r.model && <span>{r.model}</span>}
                              {r.ip_address && <span>IP: {r.ip_address}</span>}
                              {r.mac_address && <span>MAC: {r.mac_address}</span>}
                            </div>
                          </div>
                        </div>

                        {/* Action buttons */}
                        <div className="flex items-center gap-1.5 shrink-0">
                          {/* Link to Billing button — prominent for unmanaged routers */}
                          {!isManaged ? (
                            <button
                              onClick={() => openLinkModal(r)}
                              title="Link this router to the billing engine"
                              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-500/20 text-amber-400 hover:bg-amber-500/30 text-xs font-medium transition-colors border border-amber-500/30"
                            >
                              <Link2 className="w-3.5 h-3.5" /> Link to Billing
                            </button>
                          ) : (
                            <button
                              onClick={() => openLinkModal(r)}
                              title="Update management credentials"
                              className="p-1.5 rounded-lg text-zinc-600 hover:text-blue-400 hover:bg-blue-500/10 transition-colors"
                            >
                              <Link2 className="w-4 h-4" />
                            </button>
                          )}
                          <button
                            onClick={() => openPortModal(r)}
                            className="p-1.5 rounded-lg text-zinc-600 hover:text-emerald-400 hover:bg-emerald-500/10 transition-colors"
                            title="View hardware ports"
                          >
                            <Activity className="w-4 h-4" />
                          </button>
                          <button
                            onClick={() => openVpnModal(r, tenantSlug)}
                            className="p-1.5 rounded-lg text-zinc-600 hover:text-blue-400 hover:bg-blue-500/10 transition-colors"
                            title="Remote Winbox"
                          >
                            <Plug className="w-4 h-4" />
                          </button>
                          {isManaged && (
                            <>
                              <button
                                onClick={() => restartPppoe(r)}
                                disabled={routerAction === r.id}
                                className="p-1.5 rounded-lg text-zinc-600 hover:text-cyan-400 hover:bg-cyan-500/10 transition-colors"
                                title="Restart PPPoE (disconnect sessions so they redial)"
                              >
                                {routerAction === r.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
                              </button>
                              <button
                                onClick={() => rebootRouter(r)}
                                disabled={routerAction === r.id}
                                className="p-1.5 rounded-lg text-zinc-600 hover:text-amber-400 hover:bg-amber-500/10 transition-colors"
                                title="Reboot router"
                              >
                                <Power className="w-4 h-4" />
                              </button>
                              <button
                                onClick={() => openSessions(r)}
                                className="p-1.5 rounded-lg text-zinc-600 hover:text-violet-400 hover:bg-violet-500/10 transition-colors"
                                title="View live PPPoE sessions"
                              >
                                <Users className="w-4 h-4" />
                              </button>
                              <button
                                onClick={() => openRouterLogs(r)}
                                className="p-1.5 rounded-lg text-zinc-600 hover:text-sky-400 hover:bg-sky-500/10 transition-colors"
                                title="View router logs"
                              >
                                <FileText className="w-4 h-4" />
                              </button>
                              <button
                                onClick={() => openDiag(r)}
                                className="p-1.5 rounded-lg text-zinc-600 hover:text-emerald-400 hover:bg-emerald-500/10 transition-colors"
                                title="Health, IP pools and port stats"
                              >
                                <Server className="w-4 h-4" />
                              </button>
                              <button
                                onClick={() => runFullSync(r)}
                                disabled={fullSyncing === r.id}
                                className="p-1.5 rounded-lg text-zinc-600 hover:text-blue-400 hover:bg-blue-500/10 transition-colors"
                                title="Full sync (all subscriptions, payment wall, RADIUS)"
                              >
                                {fullSyncing === r.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle className="w-4 h-4" />}
                              </button>
                            </>
                          )}
                          <button
                            onClick={() => deleteRouter(r.id, r.name)}
                            disabled={deleting === r.id}
                            className="p-1.5 rounded-lg text-zinc-600 hover:text-red-400 hover:bg-red-500/10 transition-colors"
                            title="Delete router"
                          >
                            {deleting === r.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                          </button>
                        </div>
                      </div>

                      {/* Unmanaged call-to-action strip */}
                      {!isManaged && (
                        <div className="mt-3 pt-3 border-t border-amber-500/20 flex items-center gap-2 text-xs text-amber-400/80">
                          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                          <span>This router is not linked to billing. Click <strong>Link to Billing</strong> to enable auto-provisioning of PPPoE secrets.</span>
                        </div>
                      )}
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
          <div className="text-center">
            <Button variant="outline" onClick={() => setActiveTab("link")} className="gap-2 border-zinc-700/50 text-zinc-300">
              <Link2 className="w-4 h-4" /> Link New Router
            </Button>
          </div>
        </div>
      )}

      {/* LINK ROUTER TAB */}
      {activeTab === "link" && (
        <div className="space-y-5">

          {/* API Key */}
          <Card className="bg-zinc-900/60 border-zinc-800/50">
            <CardContent className="p-4 flex items-center justify-between gap-4 flex-wrap">
              <div className="min-w-0">
                <p className="text-xs text-zinc-500 mb-1 font-medium uppercase tracking-wide">Enrollment API Key</p>
                {apiKey
                  ? <code className="text-sm text-amber-400 font-mono break-all">{apiKey}</code>
                  : <p className="text-zinc-500 text-sm">No API key yet — generate one to start.</p>}
              </div>
              <Button onClick={generateKey} disabled={generating} size="sm" className="gap-2 shrink-0">
                {generating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Key className="w-3.5 h-3.5" />}
                {apiKey ? "Regenerate" : "Generate Key"}
              </Button>
            </CardContent>
          </Card>

          {apiKey && (
            <>
              {/* Billing server URL — shared by both modes */}
              <div className="flex items-center gap-3">
                <Globe className="w-4 h-4 text-zinc-500 shrink-0" />
                <input
                  type="text"
                  value={appUrl}
                  onChange={(e) => { setAppUrl(e.target.value); localStorage.setItem("router_link_app_url", e.target.value); }}
                  placeholder="https://your-billing-server.com"
                  className="flex-1 bg-zinc-800/50 border border-zinc-700/50 rounded-lg px-3 py-2 text-sm text-white font-mono focus:outline-none focus:ring-2 focus:ring-blue-500/40"
                />
              </div>

              {/* Mode picker */}
              <div className="grid grid-cols-2 gap-3">
                <button
                  onClick={() => { setLinkMode("direct"); setWgResult(null); setWgError(null); }}
                  className={`rounded-xl border p-4 text-left transition-all ${linkMode === "direct" ? "border-blue-500/60 bg-blue-500/10" : "border-zinc-700/50 bg-zinc-900/40 hover:border-zinc-600/50"}`}
                >
                  <div className="flex items-center gap-2 mb-1">
                    <Globe className={`w-4 h-4 ${linkMode === "direct" ? "text-blue-400" : "text-zinc-500"}`} />
                    <span className={`text-sm font-semibold ${linkMode === "direct" ? "text-blue-300" : "text-zinc-300"}`}>Direct Connection</span>
                  </div>
                  <p className="text-xs text-zinc-500">Router has a public IP reachable from this server.</p>
                </button>
                <button
                  onClick={() => setLinkMode("wireguard")}
                  className={`rounded-xl border p-4 text-left transition-all ${linkMode === "wireguard" ? "border-violet-500/60 bg-violet-500/10" : "border-zinc-700/50 bg-zinc-900/40 hover:border-zinc-600/50"}`}
                >
                  <div className="flex items-center gap-2 mb-1">
                    <Lock className={`w-4 h-4 ${linkMode === "wireguard" ? "text-violet-400" : "text-zinc-500"}`} />
                    <span className={`text-sm font-semibold ${linkMode === "wireguard" ? "text-violet-300" : "text-zinc-300"}`}>WireGuard / NAT</span>
                  </div>
                  <p className="text-xs text-zinc-500">Router is behind NAT — dials home over an encrypted tunnel.</p>
                </button>
              </div>

              {/* ── DIRECT MODE ─────────────────────────────────────────── */}
              {linkMode === "direct" && (
                <div className="space-y-4">
                  <Card className="bg-zinc-900/60 border-zinc-800/50">
                    <CardHeader className="pb-3">
                      <CardTitle className="text-white text-sm flex items-center gap-2">
                        <Shield className="w-4 h-4 text-amber-400" /> Router API Credentials
                        <span className="text-xs bg-amber-500/20 text-amber-400 px-2 py-0.5 rounded-full">Recommended</span>
                      </CardTitle>
                      <CardDescription className="text-xs">Include these so the router auto-links on first contact. Without them you link manually from the Routers tab.</CardDescription>
                    </CardHeader>
                    {showCredentials ? (
                      <CardContent className="space-y-2 pt-0">
                        <input type="text" value={mgmtUser} onChange={(e) => setMgmtUser(e.target.value)} placeholder="Username (usually admin)" className="w-full bg-zinc-800/50 border border-zinc-700/50 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:ring-2 focus:ring-blue-500/50" />
                        <div className="flex gap-2">
                          <input type="password" value={mgmtPass} onChange={(e) => setMgmtPass(e.target.value)} placeholder="Password" className="flex-1 bg-zinc-800/50 border border-zinc-700/50 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:ring-2 focus:ring-blue-500/50" />
                          <input type="text" value={mgmtPort} onChange={(e) => setMgmtPort(e.target.value)} placeholder="8728" className="w-20 bg-zinc-800/50 border border-zinc-700/50 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:ring-2 focus:ring-blue-500/50" />
                        </div>
                      </CardContent>
                    ) : (
                      <CardContent className="pt-0"><Button variant="outline" onClick={() => setShowCredentials(true)} size="sm" className="gap-2 border-zinc-700/50 text-zinc-300"><Shield className="w-3.5 h-3.5" /> Add Credentials</Button></CardContent>
                    )}
                  </Card>

                  <Card className="bg-zinc-900/60 border-zinc-800/50">
                    <CardHeader className="pb-3">
                      <CardTitle className="text-white text-sm flex items-center gap-2"><Terminal className="w-4 h-4 text-green-400" /> Paste in MikroTik Terminal</CardTitle>
                      <CardDescription className="text-xs">One command — downloads &amp; runs the enrollment script</CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-3 pt-0">
                      {mgmtUser && mgmtPass ? (
                        <div className="bg-green-500/10 border border-green-500/30 rounded-lg p-2.5 flex items-center gap-2">
                          <Check className="w-3.5 h-3.5 text-green-400 shrink-0" />
                          <p className="text-xs text-green-300">Credentials included — router auto-links on first contact</p>
                        </div>
                      ) : (
                        <div className="bg-zinc-800/30 border border-zinc-700/30 rounded-lg p-2.5 flex items-center gap-2">
                          <AlertCircle className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                          <p className="text-xs text-zinc-500">No credentials — router enrolls, then link it manually from the Routers tab</p>
                        </div>
                      )}
                      <pre className="bg-zinc-950 border border-zinc-700/50 rounded-lg p-3 text-xs text-green-400 font-mono overflow-x-auto whitespace-pre-wrap">{buildCommand()}</pre>
                      <Button onClick={() => { navigator.clipboard.writeText(buildCommand()); setCopied(true); toast.success("Copied!"); setTimeout(() => setCopied(false), 3000); }} className="gap-2 w-full">
                        {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}{copied ? "Copied!" : "Copy Command"}
                      </Button>
                    </CardContent>
                  </Card>

                  <Card className="bg-zinc-900/60 border-zinc-800/50">
                    <CardContent className="p-4 space-y-3">
                      <div className="flex items-center gap-2">
                        <div className={`w-2.5 h-2.5 rounded-full ${connectionStatus?.connected && isOnline ? "bg-green-500 shadow-lg shadow-green-500/30" : connectionStatus?.status === "watching" ? "bg-amber-500 animate-pulse" : "bg-zinc-600"}`} />
                        <span className="text-sm text-zinc-300">
                          {connectionStatus?.connected && isOnline ? "Router detected & online"
                            : connectionStatus?.status === "watching" ? `Listening for router... (${watchAttempts} checks)`
                            : "Waiting for router to check in"}
                        </span>
                      </div>
                      {connectionStatus?.router && (
                        <div className="bg-zinc-800/30 border border-zinc-700/50 rounded-lg p-3 space-y-0.5">
                          <p className="text-sm text-white font-medium">{connectionStatus.router.name} <span className="text-zinc-500 font-normal">({connectionStatus.router.model || "Unknown"})</span></p>
                          <p className="text-xs text-zinc-500 font-mono">{connectionStatus.router.ip}</p>
                          <p className="text-xs mt-1">{connectionStatus.router.has_connection ? <span className="text-green-400">✓ Fully managed</span> : <span className="text-amber-400">Go to All Routers → Link to Billing to finish setup</span>}</p>
                        </div>
                      )}
                      {lastError && <p className="text-xs text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2">{lastError}</p>}
                    </CardContent>
                  </Card>
                </div>
              )}

              {/* ── WIREGUARD MODE ──────────────────────────────────────── */}
              {linkMode === "wireguard" && (
                <div className="space-y-4">

                  {/* Tunnel server status bar */}
                  <Card className="bg-zinc-900/60 border-zinc-800/50">
                    <CardContent className="p-3 flex items-center justify-between gap-3 flex-wrap">
                      <div className="flex items-center gap-4 text-xs flex-wrap">
                        <div className="flex items-center gap-1.5">
                          <span className={`w-2 h-2 rounded-full ${tunnelServer?.readiness?.ready ? "bg-green-500" : "bg-amber-500"}`} />
                          <span className="text-zinc-400">{tunnelServer?.readiness?.ready ? "WireGuard ready" : "Tunnel server setup required"}</span>
                        </div>
                        {tunnelServer?.serverEndpoint && (
                          <span className="text-zinc-500 font-mono">{tunnelServer.serverEndpoint}:{tunnelServer.serverPort}</span>
                        )}
                        <span className="text-zinc-600">{tunnels.length} active tunnel{tunnels.length !== 1 ? "s" : ""}</span>
                      </div>
                      <div className="flex gap-2">
                        <Button variant="outline" size="sm" onClick={syncTunnelHealth} disabled={syncingHealth} className="gap-1.5 border-zinc-700/50 text-zinc-400 h-7 text-xs">
                          {syncingHealth ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />} Sync
                        </Button>
                        <Button variant="outline" size="sm" onClick={viewServerSetupScript} className="gap-1.5 border-zinc-700/50 text-zinc-400 h-7 text-xs">
                          <Terminal className="w-3 h-3" /> Server Setup
                        </Button>
                      </div>
                    </CardContent>
                  </Card>

                  {tunnelServer?.readiness && !tunnelServer.readiness.ready && (
                    <Card className="border-amber-500/20 bg-amber-500/5">
                      <CardContent className="p-4 space-y-2">
                        <p className="text-sm font-medium text-amber-300">Prepare the WireGuard tunnel server</p>
                        <p className="text-xs text-amber-200/80">
                          Set the public IP/DNS of your WireGuard VPS under Settings &gt; General &gt; Remote Access VPN (or WG_SERVER_ENDPOINT), allow inbound UDP {tunnelServer.serverPort || 51820}, then click Server Setup and run that script as root on the VPS. Router scripts can be generated once the endpoint is set; the router dials out, so it needs no public IP.
                        </p>
                        {tunnelServer.readiness.blockers?.map((blocker) => (
                          <p key={blocker} className="text-xs text-amber-100/70">• {blocker}</p>
                        ))}
                      </CardContent>
                    </Card>
                  )}

                  {/* New router form / generated script */}
                  {!wgResult ? (
                    <Card className="bg-zinc-900/60 border-zinc-800/50">
                      <CardHeader className="pb-3">
                        <CardTitle className="text-white text-sm flex items-center gap-2"><Lock className="w-4 h-4 text-violet-400" /> New Router Details</CardTitle>
                        <CardDescription className="text-xs">Generates a single script — paste it once on the MikroTik terminal to set everything up automatically.</CardDescription>
                      </CardHeader>
                      <CardContent className="space-y-3 pt-0">
                        <div>
                          <label className="block text-xs text-zinc-400 mb-1">Router name</label>
                          <input type="text" value={wgForm.routerName} onChange={(e) => setWgForm({ ...wgForm, routerName: e.target.value })} placeholder="e.g. Branch-Nairobi" className="w-full bg-zinc-800/50 border border-zinc-700/50 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:ring-2 focus:ring-violet-500/50" />
                        </div>
                        <div>
                          <label className="block text-xs text-zinc-400 mb-1">API password <span className="text-zinc-600">(will be set on the router)</span></label>
                          <input type="password" value={wgForm.apiPassword} onChange={(e) => setWgForm({ ...wgForm, apiPassword: e.target.value })} placeholder="Choose a strong password" className="w-full bg-zinc-800/50 border border-zinc-700/50 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:ring-2 focus:ring-violet-500/50" />
                          <p className="text-xs text-zinc-600 mt-1">Script creates a <strong className="text-zinc-400">billing</strong> user on the router with this password.</p>
                        </div>
                        <div>
                          <label className="block text-xs text-zinc-400 mb-1">API port</label>
                          <input type="number" value={wgForm.apiPort} onChange={(e) => setWgForm({ ...wgForm, apiPort: e.target.value })} className="w-28 bg-zinc-800/50 border border-zinc-700/50 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:ring-2 focus:ring-violet-500/50" />
                        </div>
                        {wgError && (
                          <div className="bg-red-500/10 border border-red-500/30 rounded-lg p-3 flex items-start gap-2">
                            <AlertCircle className="w-4 h-4 text-red-400 mt-0.5 shrink-0" />
                            <p className="text-xs text-red-400">{wgError}</p>
                          </div>
                        )}
                        <Button onClick={generateWgScript} disabled={wgGenerating || !tunnelServer?.readiness?.canGenerateScripts} className="gap-2 w-full bg-violet-600 hover:bg-violet-700">
                          {wgGenerating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Lock className="w-4 h-4" />}
                          {wgGenerating ? "Generating…" : "Generate Link Script"}
                        </Button>
                      </CardContent>
                    </Card>
                  ) : (
                    <Card className="bg-zinc-900/60 border-violet-500/30">
                      <CardHeader className="pb-3">
                        <div className="flex items-start justify-between gap-3">
                          <div>
                            <CardTitle className="text-white text-sm flex items-center gap-2">
                              <Check className="w-4 h-4 text-green-400" /> Script Ready — Paste in MikroTik Terminal
                            </CardTitle>
                            <p className="text-xs text-zinc-500 mt-1">Tunnel IP: <span className="font-mono text-violet-300">{wgResult.tunnelIp?.split("/")[0]}</span></p>
                          </div>
                          <button onClick={() => { setWgResult(null); setWgError(null); }} className="text-zinc-500 hover:text-zinc-300 text-xs shrink-0">Change</button>
                        </div>
                      </CardHeader>
                      <CardContent className="space-y-3 pt-0">
                        <div className="bg-amber-500/5 border border-amber-500/20 rounded-lg p-2.5 flex items-start gap-2">
                          <AlertCircle className="w-3.5 h-3.5 text-amber-400 mt-0.5 shrink-0" />
                          <p className="text-xs text-amber-300/90">Contains private keys — paste once on the router and keep it private.</p>
                        </div>
                        <pre className="bg-zinc-950 border border-zinc-700/50 rounded-lg p-3 text-xs text-green-400 font-mono overflow-x-auto whitespace-pre max-h-64 overflow-y-auto">{wgResult.script}</pre>
                        <Button onClick={() => { navigator.clipboard.writeText(wgResult.script); setWgCopied(true); toast.success("Script copied!"); setTimeout(() => setWgCopied(false), 3000); }} className="gap-2 w-full bg-violet-600 hover:bg-violet-700">
                          {wgCopied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                          {wgCopied ? "Copied!" : "Copy Script"}
                        </Button>
                        <div className="bg-zinc-800/30 rounded-lg p-3 text-xs text-zinc-400 space-y-1">
                          <p className="font-medium text-zinc-300">The script does 4 things automatically:</p>
                          <p>① Sets up WireGuard &amp; connects to billing server</p>
                          <p>② Enables MikroTik API on port {wgForm.apiPort}</p>
                          <p>③ Creates <strong className="text-zinc-300">billing</strong> API user with your password</p>
                          <p>④ Enrolls router — appears in All Routers as managed</p>
                        </div>
                      </CardContent>
                    </Card>
                  )}

                  {/* Active tunnels (inline, collapsible) */}
                  {tunnels.length > 0 && (
                    <div>
                      <p className="text-xs text-zinc-500 font-medium mb-2 flex items-center gap-1.5">
                        <Shield className="w-3.5 h-3.5 text-violet-400" /> Active Tunnels ({tunnels.length})
                      </p>
                      <div className="space-y-2">
                        {tunnels.map((t) => (
                          <Card key={t.connectionId} className="bg-zinc-900/40 border-zinc-800/40">
                            <CardContent className="p-3 flex items-center justify-between gap-3 flex-wrap">
                              <div className="flex items-center gap-2.5 min-w-0">
                                <span className={`w-2 h-2 rounded-full shrink-0 ${t.tunnelActive ? "bg-green-500 shadow-sm shadow-green-500/40" : "bg-red-500"}`} />
                                <div className="min-w-0">
                                  <p className="text-white text-sm font-medium truncate">{t.routerName || "Router"}</p>
                                  <p className="text-zinc-500 text-xs font-mono">{t.tunnelIp?.split("/")[0] || "—"} · {t.tunnelActive ? "handshake OK" : "no handshake"}</p>
                                </div>
                              </div>
                              <div className="flex gap-1.5">
                                <Button variant="outline" size="sm" onClick={() => viewTunnelScript(t.connectionId, t.routerName)} disabled={tunnelBusy === t.connectionId} className="gap-1 border-zinc-700/50 text-zinc-400 h-7 text-xs">
                                  <Terminal className="w-3 h-3" /> Script
                                </Button>
                                <Button variant="outline" size="sm" onClick={() => removeTunnel(t.connectionId, t.routerName)} disabled={tunnelBusy === t.connectionId} className="gap-1 border-red-500/20 text-red-400 hover:bg-red-500/10 h-7 text-xs">
                                  {tunnelBusy === t.connectionId ? <Loader2 className="w-3 h-3 animate-spin" /> : <Trash2 className="w-3 h-3" />}
                                </Button>
                              </div>
                            </CardContent>
                          </Card>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* ── Link to Billing Modal ───────────────────────────────────────────── */}
      {linkModal && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4">
          <div className="bg-zinc-900 border border-zinc-700/60 rounded-2xl w-full max-w-md shadow-2xl">
            {/* Header */}
            <div className="flex items-center justify-between p-5 border-b border-zinc-800">
              <div>
                <h3 className="text-lg font-semibold text-white flex items-center gap-2">
                  <Link2 className="w-5 h-5 text-amber-400" />
                  {linkModal.router.linked_mikrotik_connection_id ? 'Update Credentials' : 'Link to Billing'}
                </h3>
                <p className="text-xs text-zinc-500 mt-0.5">{linkModal.router.name || linkModal.router.identity}</p>
              </div>
              <button onClick={closeLinkModal} className="text-zinc-500 hover:text-white transition-colors">
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Body */}
            <div className="p-5">
              {linkSuccess ? (
                /* Success state */
                <div className="text-center space-y-4">
                  <div className="w-14 h-14 bg-green-500/20 rounded-full flex items-center justify-center mx-auto">
                    <Check className="w-7 h-7 text-green-400" />
                  </div>
                  <div>
                    <p className="text-white font-semibold">Real Connection Verified & Linked!</p>
                    <p className="text-zinc-400 text-sm mt-1">
                      {linkSuccess.subscriptions_synced > 0
                        ? `${linkSuccess.subscriptions_synced} existing subscription(s) were synced to this router.`
                        : 'No existing subscriptions to sync. New subscriptions will provision automatically.'}
                    </p>
                  </div>
                  <div className="bg-zinc-800/60 rounded-lg p-3 text-left text-xs text-zinc-400 space-y-1">
                    <p>✅ Live connection test passed{linkSuccess.test_ip ? ` (${linkSuccess.test_ip})` : ""}</p>
                    <p>✅ MikroTik connection saved</p>
                    <p>✅ Router marked as managed</p>
                    {linkSuccess.subscriptions_synced > 0 && <p>✅ {linkSuccess.subscriptions_synced} PPPoE secret(s) synced</p>}
                    <p className="text-zinc-500 pt-1">New subscriptions linked to this router will auto-provision their PPPoE secrets.</p>
                  </div>
                  <button
                    onClick={closeLinkModal}
                    className="w-full px-4 py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-medium transition-colors"
                  >
                    Done
                  </button>
                </div>
              ) : (
                /* Form state */
                <form onSubmit={handleLinkToBilling} className="space-y-4">
                  <div className="bg-amber-500/10 border border-amber-500/30 rounded-lg p-3 text-xs text-amber-300">
                    <p className="font-medium mb-1">What happens when you link?</p>
                    <ul className="space-y-0.5 text-amber-400/80">
                      <li>• A MikroTik connection is created with these credentials</li>
                      <li>• Subscriptions on this router auto-provision PPPoE secrets</li>
                      <li>• Status/suspend/reactivate events sync automatically</li>
                    </ul>
                  </div>

                  <div>
                    <label className="block text-sm text-zinc-300 mb-1.5">Router API Username</label>
                    <input
                      type="text"
                      required
                      value={linkForm.username}
                      onChange={(e) => setLinkForm({ ...linkForm, username: e.target.value })}
                      placeholder="admin"
                      className="w-full bg-zinc-800/60 border border-zinc-700/50 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:ring-2 focus:ring-amber-500/50"
                    />
                  </div>

                  <div>
                    <label className="block text-sm text-zinc-300 mb-1.5">Router API Password</label>
                    <input
                      type="password"
                      required
                      value={linkForm.password}
                      onChange={(e) => setLinkForm({ ...linkForm, password: e.target.value })}
                      placeholder="Router password"
                      className="w-full bg-zinc-800/60 border border-zinc-700/50 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:ring-2 focus:ring-amber-500/50"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-sm text-zinc-300 mb-1.5">API Port</label>
                      <input
                        type="number"
                        required
                        value={linkForm.port}
                        onChange={(e) => setLinkForm({ ...linkForm, port: e.target.value })}
                        placeholder="8728"
                        className="w-full bg-zinc-800/60 border border-zinc-700/50 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:ring-2 focus:ring-amber-500/50"
                      />
                    </div>
                    <div>
                      <label className="block text-sm text-zinc-300 mb-1.5">Connection Type</label>
                      <select
                        value={linkForm.connection_type}
                        onChange={(e) => setLinkForm({ ...linkForm, connection_type: e.target.value, port: e.target.value === 'ssh' ? '22' : '8728' })}
                        className="w-full bg-zinc-800/60 border border-zinc-700/50 rounded-lg px-3 py-2.5 text-sm text-white focus:outline-none focus:ring-2 focus:ring-amber-500/50"
                      >
                        <option value="api">API (port 8728)</option>
                        <option value="api-ssl">API-SSL (port 8729)</option>
                        <option value="ssh">SSH (port 22)</option>
                      </select>
                    </div>
                  </div>

                  <div>
                    <label className="block text-sm text-zinc-300 mb-1.5">Connection IP</label>
                    <input
                      type="text"
                      value={linkForm.test_ip}
                      onChange={(e) => setLinkForm({ ...linkForm, test_ip: e.target.value })}
                      placeholder="IP your billing server can reach (VPN/LAN)"
                      className="w-full bg-zinc-800/60 border border-zinc-700/50 rounded-lg px-3 py-2.5 text-sm text-white font-mono focus:outline-none focus:ring-2 focus:ring-amber-500/50"
                    />
                    <p className="text-xs text-zinc-500 mt-1">
                      Use the router&apos;s VPN or LAN address if the reported IP is behind NAT.
                    </p>
                  </div>

                  <div className="bg-zinc-800/40 rounded-lg px-3 py-2.5 text-xs text-zinc-500 space-y-0.5">
                    {linkModal.router.ip_address && <p>Reported IP: <span className="text-zinc-300 font-mono">{linkModal.router.ip_address}</span></p>}
                    {linkModal.router.mac_address && <p>MAC: <span className="text-zinc-300 font-mono">{linkModal.router.mac_address}</span></p>}
                    {linkModal.router.model && <p>Model: <span className="text-zinc-300">{linkModal.router.model}</span></p>}
                  </div>

                  {linkError && (
                    <div className="bg-red-500/10 border border-red-500/30 rounded-lg p-3 space-y-2">
                      <div className="flex items-start gap-2">
                        <AlertCircle className="w-4 h-4 text-red-400 mt-0.5 shrink-0" />
                        <p className="text-sm text-red-400 font-medium">{linkError.message}</p>
                      </div>
                      {(linkError.testIp || linkError.testPort) && (
                        <div className="text-xs text-red-400/70 pl-6 space-y-0.5">
                          {linkError.testIp && <p>Tested IP: <span className="font-mono text-red-300">{linkError.testIp}</span></p>}
                          {linkError.testPort && <p>Tested port: <span className="font-mono text-red-300">{linkError.testPort}</span></p>}
                        </div>
                      )}
                      {linkError.rawError && linkError.rawError !== linkError.message && (
                        <details className="pl-6">
                          <summary className="text-xs text-red-400/60 cursor-pointer hover:text-red-400">Technical detail</summary>
                          <code className="block mt-1 text-xs text-red-300/70 font-mono bg-red-950/30 rounded px-2 py-1 break-all">{linkError.rawError}</code>
                        </details>
                      )}
                      {linkError.code === "NO_ROUTER_IP" && (
                        <p className="text-xs text-amber-300/90 pl-6">
                          Run the install script from <strong>Router Link</strong> or <strong>Link New Router</strong> first so the router reports in.
                        </p>
                      )}
                      {linkError.code === "CONNECTION_TEST_FAILED" && (
                        <p className="text-xs text-amber-300/90 pl-6">
                          Your server must reach the MikroTik API on this IP. If the router is behind NAT, set up VPN (Remote Winbox on this page) and use the VPN IP above. Enable API on the router: IP → Services → api (port 8728).
                        </p>
                      )}
                    </div>
                  )}

                  <div className="flex gap-3 pt-1">
                    <button
                      type="button"
                      onClick={closeLinkModal}
                      className="flex-1 px-4 py-2.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 rounded-lg text-sm font-medium transition-colors"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={linking}
                      className="flex-1 px-4 py-2.5 bg-amber-500 hover:bg-amber-600 disabled:opacity-60 text-zinc-900 rounded-lg text-sm font-semibold transition-colors flex items-center justify-center gap-2"
                    >
                      {linking && linkPhase === "testing" && <><Loader2 className="w-4 h-4 animate-spin" /> Testing connection...</>}
                      {linking && linkPhase !== "testing" && <><Loader2 className="w-4 h-4 animate-spin" /> Saving...</>}
                      {!linking && <><Link2 className="w-4 h-4" /> Link to Billing</>}
                    </button>
                  </div>
                </form>
              )}
            </div>
          </div>
        </div>
      )}


      {/* WireGuard Script Modal */}
      {scriptModal && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
          <div className="bg-zinc-900 border border-zinc-700/50 rounded-2xl w-full max-w-2xl max-h-[85vh] flex flex-col">
            <div className="p-4 border-b border-zinc-800 flex items-center justify-between shrink-0">
              <h3 className="text-base font-semibold text-white flex items-center gap-2 min-w-0">
                <Terminal className="w-5 h-5 text-blue-400 shrink-0" />
                <span className="truncate">{scriptModal.title}</span>
              </h3>
              <button onClick={() => setScriptModal(null)} className="text-zinc-400 hover:text-white shrink-0">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-6 space-y-4 overflow-y-auto">
              {scriptModal.hint && (
                <div className="bg-blue-500/10 border border-blue-500/30 rounded-lg p-3 text-blue-300 text-xs">{scriptModal.hint}</div>
              )}
              <div className="bg-amber-500/5 border border-amber-500/20 rounded-lg p-3 text-amber-300/90 text-xs flex items-start gap-2">
                <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                <span>This script contains the router&apos;s private key. Apply it once on the router, then keep it secret.</span>
              </div>
              <pre className="bg-zinc-950 border border-zinc-700/50 rounded-lg p-4 text-xs text-green-400 font-mono overflow-x-auto whitespace-pre-wrap">
                {scriptModal.script}
              </pre>
              <Button onClick={copyScript} className="gap-2 w-full">
                {scriptCopied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                {scriptCopied ? "Copied!" : "Copy Script"}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Hardware / Port Map Modal */}
      {portModal && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4" onClick={() => setPortModal(null)}>
          <div className="bg-zinc-900 border border-zinc-700/50 rounded-2xl w-full max-w-3xl max-h-[85vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
            <div className="p-4 border-b border-zinc-800 flex items-center justify-between shrink-0">
              <div>
                <h3 className="text-base font-semibold text-white flex items-center gap-2">
                  <Router className="w-4 h-4 text-emerald-400" /> {portModal.router?.name || portModal.router?.identity || 'Router'} hardware
                </h3>
                <p className="text-xs text-zinc-500 mt-0.5">
                  {portModal.data?.model || portModal.router?.model || 'Unknown model'} · RouterOS {portModal.data?.version || '—'}
                  {portStreamLive && <span className="ml-2 text-emerald-400">● LIVE</span>}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button onClick={() => openPortModal(portModal.router)} className="p-1.5 rounded-lg text-zinc-500 hover:text-white" title="Refresh">
                  <RefreshCw className={`w-4 h-4 ${portLoading ? 'animate-spin' : ''}`} />
                </button>
                <button onClick={() => setPortModal(null)} className="text-zinc-400 hover:text-white"><X className="w-5 h-5" /></button>
              </div>
            </div>
            <div className="p-6 overflow-y-auto space-y-6">
              {portLoading ? (
                <div className="flex items-center justify-center gap-2 py-12 text-zinc-400 text-sm">
                  <Loader2 className="w-4 h-4 animate-spin" /> Reading router interfaces…
                </div>
              ) : portModal.error ? (
                <div className="bg-amber-500/10 border border-amber-500/30 rounded-lg p-4 text-sm text-amber-300">{portModal.error}</div>
              ) : (
                <>
                  <div className="flex flex-col sm:flex-row items-center gap-6">
                    <div className="w-full sm:w-1/2 rounded-xl bg-zinc-800/40 border border-zinc-700/50 p-4 flex items-center justify-center">
                      {/powerbox|750p|rb750/i.test(portModal.data?.model || '') ? (
                        <img src="/router-images/1446_xl.webp" alt={portModal.data?.model} className="max-h-56 object-contain" />
                      ) : (
                        <div className="grid grid-cols-3 gap-2">
                          {(portModal.data?.ports || []).filter((p) => p.type === 'ether').map((p) => (
                            <span key={p.name} className={`px-3 py-2 rounded text-xs font-mono ${p.disabled ? 'bg-red-500/15 text-red-400' : p.running ? 'bg-emerald-500/15 text-emerald-400' : 'bg-zinc-700/40 text-zinc-400'}`}>{p.name}</span>
                          ))}
                        </div>
                      )}
                    </div>
                    <div className="w-full sm:w-1/2">
                      <p className="text-xs uppercase tracking-wider text-zinc-500 mb-3">Port status</p>
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                        {(portModal.data?.ports || []).map((p) => (
                          <div key={p.name} className={`rounded-lg border p-2.5 ${p.disabled ? 'border-red-500/40 bg-red-500/10' : p.running ? 'border-emerald-500/40 bg-emerald-500/10' : 'border-zinc-700 bg-zinc-800/50'}`}>
                            <div className="flex items-center justify-between mb-1">
                              <span className={`font-mono text-xs font-semibold ${p.disabled ? 'text-red-400' : p.running ? 'text-emerald-400' : 'text-zinc-500'}`}>{p.name}</span>
                              <span className={`w-2 h-2 rounded-full ${p.disabled ? 'bg-red-400' : p.running ? 'bg-emerald-400' : 'bg-zinc-500'} ${p.rx_bps > 0 || p.tx_bps > 0 ? 'animate-pulse' : ''}`} />
                            </div>
                            <div className="text-[10px] text-zinc-400">{p.disabled ? 'Disabled' : p.running ? 'Active' : 'No link'}</div>
                            {(p.rx_bps > 0 || p.tx_bps > 0) && (
                              <div className="text-[10px] font-mono text-emerald-400 mt-1">↓{formatBps(p.rx_bps)} ↑{formatBps(p.tx_bps)}</div>
                            )}
                          </div>
                        ))}
                      </div>
                      <p className="text-xs text-zinc-500 mt-4">
                        <span className="text-emerald-400">●</span> link up · <span className="text-zinc-400">●</span> unused · <span className="text-red-400">●</span> disabled · rates are a 2-second average from the router
                      </p>
                    </div>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="text-left text-xs uppercase tracking-wider text-zinc-500 border-b border-zinc-800">
                          <th className="py-2">Port</th><th>Status</th><th>Speed</th><th>Live RX / TX</th><th>Total RX / TX</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(portModal.data?.ports || []).map((p) => (
                          <tr key={p.name} className="border-b border-zinc-800/50 text-zinc-300">
                            <td className="py-2 font-mono font-medium">{p.name}</td>
                            <td className={p.disabled ? 'text-red-400' : p.running ? 'text-emerald-400' : 'text-zinc-500'}>{p.disabled ? 'Disabled' : p.running ? 'Active' : 'Not connected'}</td>
                            <td className="text-zinc-500">{p.speed || '—'}</td>
                            <td className={`text-xs font-mono ${p.rx_bps > 0 || p.tx_bps > 0 ? 'text-emerald-400' : 'text-zinc-600'}`}>
                              {p.rx_bps > 0 || p.tx_bps > 0 ? `↓ ${formatBps(p.rx_bps)} / ↑ ${formatBps(p.tx_bps)}` : '—'}
                            </td>
                            <td className="text-xs text-zinc-500 font-mono">{formatBytes(p.rx_bytes)} / {formatBytes(p.tx_bytes)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Router diagnostics: health, pools, interfaces */}
      {diagModal && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4" onClick={() => setDiagModal(null)}>
          <div className="bg-zinc-900 border border-zinc-700/50 rounded-2xl w-full max-w-3xl max-h-[85vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
            <div className="p-4 border-b border-zinc-800 flex items-center justify-between shrink-0">
              <h3 className="text-base font-semibold text-white flex items-center gap-2">
                <Server className="w-4 h-4 text-emerald-400" /> Diagnostics — {diagModal.router?.name}
              </h3>
              <div className="flex items-center gap-2">
                <button onClick={() => fetchDiag(diagModal.router, diagModal.tab)} className="p-1.5 rounded-lg text-zinc-500 hover:text-white" title="Refresh">
                  <RefreshCw className="w-4 h-4" />
                </button>
                <button onClick={() => setDiagModal(null)} className="text-zinc-400 hover:text-white"><X className="w-5 h-5" /></button>
              </div>
            </div>
            <div className="flex gap-2 px-4 pt-3">
              {[['health', 'Health'], ['pools', 'IP Pools'], ['interfaces', 'Ports']].map(([id, label]) => (
                <button
                  key={id}
                  onClick={() => { setDiagModal((p) => ({ ...p, tab: id, data: null })); fetchDiag(diagModal.router, id); }}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium ${diagModal.tab === id ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-400 hover:text-white'}`}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="p-4 overflow-auto flex-1">
              {!diagModal.data ? (
                <div className="flex items-center justify-center gap-2 py-12 text-zinc-400 text-sm"><Loader2 className="w-4 h-4 animate-spin" /> Loading…</div>
              ) : diagModal.tab === 'health' ? (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  {[
                    ['Uptime', diagModal.data.uptime || '—'],
                    ['CPU load', diagModal.data.cpu_load !== null ? `${diagModal.data.cpu_load}%` : '—'],
                    ['Memory used', `${diagModal.data.memory_used_pct}% (${formatBytes(diagModal.data.memory_free)} free)`],
                    ['Disk used', `${diagModal.data.disk_used_pct}% (${formatBytes(diagModal.data.disk_free)} free)`],
                    ['Model', diagModal.data.board_name || '—'],
                    ['RouterOS', diagModal.data.version || '—'],
                    ['CPU', diagModal.data.cpu || '—'],
                    ['Architecture', diagModal.data.architecture || '—'],
                  ].map(([k, v]) => (
                    <div key={k} className="bg-zinc-800/40 border border-zinc-700/40 rounded-xl p-3">
                      <div className="text-[11px] text-zinc-500">{k}</div>
                      <div className="text-sm font-semibold text-white mt-1 break-all">{v}</div>
                    </div>
                  ))}
                </div>
              ) : diagModal.tab === 'pools' ? (
                <table className="w-full text-sm">
                  <thead><tr className="text-left text-xs uppercase tracking-wider text-zinc-500 border-b border-zinc-800"><th className="py-2">Pool</th><th>Ranges</th><th>Used</th></tr></thead>
                  <tbody>
                    {(diagModal.data.pools || []).map((p, i) => (
                      <tr key={i} className="border-b border-zinc-800/50 text-zinc-300">
                        <td className="py-2 font-medium text-white">{p.name}</td>
                        <td className="font-mono text-xs text-zinc-400">{p.ranges}</td>
                        <td className="font-semibold text-cyan-300">{p.used}</td>
                      </tr>
                    ))}
                    {(diagModal.data.pools || []).length === 0 && <tr><td colSpan="3" className="py-6 text-center text-zinc-500">No pools found.</td></tr>}
                  </tbody>
                </table>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead><tr className="text-left text-xs uppercase tracking-wider text-zinc-500 border-b border-zinc-800">
                      <th className="py-2">Port</th><th>State</th><th>Live RX / TX</th><th>Errors</th><th>Drops</th><th>Total RX / TX</th>
                    </tr></thead>
                    <tbody>
                      {(diagModal.data.interfaces || []).map((p) => (
                        <tr key={p.name} className="border-b border-zinc-800/50 text-zinc-300">
                          <td className="py-2 font-mono font-medium text-white">{p.name}</td>
                          <td className={p.disabled ? 'text-red-400' : p.running ? 'text-emerald-400' : 'text-zinc-500'}>{p.disabled ? 'Disabled' : p.running ? 'Up' : 'Down'}</td>
                          <td className="text-xs font-mono">{p.rx_bps || p.tx_bps ? `↓ ${formatBps(p.rx_bps)} / ↑ ${formatBps(p.tx_bps)}` : '—'}</td>
                          <td className="text-xs font-mono text-amber-400">{p.rx_errors + p.tx_errors || '—'}</td>
                          <td className="text-xs font-mono text-amber-400">{p.rx_drops + p.tx_drops || '—'}</td>
                          <td className="text-xs font-mono text-zinc-500">{formatBytes(p.rx_bytes)} / {formatBytes(p.tx_bytes)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Router tools: logs + live sessions */}
      {routerTools && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4" onClick={() => setRouterTools(null)}>
          <div className="bg-zinc-900 border border-zinc-700/50 rounded-2xl w-full max-w-3xl max-h-[85vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
            <div className="p-4 border-b border-zinc-800 flex items-center justify-between shrink-0">
              <div>
                <h3 className="text-base font-semibold text-white flex items-center gap-2">
                  {routerTools.type === "logs"
                    ? <><FileText className="w-4 h-4 text-sky-400" /> Router logs — {routerTools.router?.name}</>
                    : <><Users className="w-4 h-4 text-violet-400" /> Live sessions — {routerTools.router?.name}</>}
                </h3>
                <p className="text-xs text-zinc-500 mt-0.5">Read directly from the router API</p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => routerTools.type === "logs" ? fetchRouterLogs(routerTools.router) : fetchSessions(routerTools.router)}
                  className="p-1.5 rounded-lg text-zinc-500 hover:text-white"
                  title="Refresh"
                >
                  <RefreshCw className={`w-4 h-4 ${toolsLoading ? "animate-spin" : ""}`} />
                </button>
                <button onClick={() => setRouterTools(null)} className="text-zinc-400 hover:text-white"><X className="w-5 h-5" /></button>
              </div>
            </div>
            <div className="p-4 overflow-auto flex-1">
              {toolsLoading ? (
                <div className="flex items-center justify-center gap-2 py-12 text-zinc-400 text-sm">
                  <Loader2 className="w-4 h-4 animate-spin" /> Loading…
                </div>
              ) : routerTools.type === "logs" ? (
                <div className="space-y-1 font-mono text-xs">
                  {(routerTools.data || []).length === 0 && <p className="text-zinc-500">No log entries.</p>}
                  {routerTools.data.map((entry, i) => (
                    <div key={entry['.id'] || i} className="flex gap-3 py-1 border-b border-zinc-800/40">
                      <span className="text-zinc-600 shrink-0 w-36">{entry.time}</span>
                      <span className={`shrink-0 w-24 ${/error|failed|timeout/i.test(entry.message || "") ? "text-red-400" : "text-emerald-500"}`}>
                        {entry.topics}
                      </span>
                      <span className="text-zinc-300 break-all">{entry.message}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs uppercase tracking-wider text-zinc-500 border-b border-zinc-800">
                      <th className="py-2">User</th><th>IP</th><th>MAC</th><th>Uptime</th><th>Profile</th><th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {(routerTools.data || []).length === 0 && (
                      <tr><td colSpan="6" className="py-6 text-center text-zinc-500">No active PPPoE sessions.</td></tr>
                    )}
                    {routerTools.data.map((s) => (
                      <tr key={s['.id'] || s.name} className="border-b border-zinc-800/50 text-zinc-300">
                        <td className="py-2 font-medium text-white">{s.name}</td>
                        <td className="font-mono text-xs">{s.address || "—"}</td>
                        <td className="font-mono text-xs text-zinc-500">{s['caller-id'] || "—"}</td>
                        <td className="text-xs">{s.uptime || "—"}</td>
                        <td className="text-xs text-zinc-400">{s.profile || "—"}</td>
                        <td>
                          <button
                            onClick={() => disconnectSession(routerTools.router, s.name)}
                            className="px-2 py-1 rounded text-xs bg-red-500/10 text-red-400 hover:bg-red-500/20"
                          >
                            Disconnect
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Remote Winbox VPN Modal */}
      {vpnModal && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50">
          <div className="bg-zinc-900 border border-zinc-700/50 rounded-2xl w-full max-w-lg">
            <div className="p-4 border-b border-zinc-800 flex items-center justify-between">
              <h3 className="text-lg font-semibold text-white flex items-center gap-2">
                <Plug className="w-5 h-5 text-blue-400" />
                Remote Winbox — {vpnModal.router?.name || "Router"}
              </h3>
              <button onClick={() => setVpnModal(null)} className="text-zinc-400 hover:text-white">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-6 space-y-4">
              {vpnLoading ? (
                <p className="text-zinc-400">Loading...</p>
              ) : vpnModal.tunnel ? (
                <>
                  <div className="bg-blue-500/10 border border-blue-500/30 rounded-lg p-4">
                    <p className="text-blue-300 text-sm font-medium mb-1">WireGuard — Remote Winbox</p>
                    <p className="text-blue-400/80 text-xs">
                      Connect your workstation to the tunnel, then open Winbox on the router&apos;s tunnel address.
                    </p>
                  </div>
                  <div className="bg-zinc-800/50 rounded-lg p-4 space-y-2">
                    <p className="text-zinc-400 text-xs font-medium">CONNECT TO</p>
                    <p className="text-white font-mono text-sm">{vpnAdminConfig?.winboxHost || `${String(vpnModal.tunnel.tunnel_ip || "").split("/")[0]}:8291`}</p>
                    <p className="text-zinc-500 text-xs">
                      API: {vpnAdminConfig?.apiHost || `${String(vpnModal.tunnel.tunnel_ip || "").split("/")[0]}:8728`}
                      {vpnModal.serverEndpoint ? ` · Server: ${vpnModal.serverEndpoint}` : ""}
                    </p>
                  </div>
                  {!vpnAdminConfig ? (
                    <Button onClick={generateVpnAdminConfig} disabled={vpnConfigBusy} className="w-full gap-2">
                      <Plug className="w-4 h-4" />
                      {vpnConfigBusy ? "Generating…" : "Generate client config"}
                    </Button>
                  ) : (
                    <>
                      <div className="bg-zinc-950 border border-zinc-700/50 rounded-lg p-4">
                        <p className="text-zinc-400 text-xs font-medium mb-2">ON THE ROUTER (once)</p>
                        <pre className="text-green-400 font-mono text-xs whitespace-pre-wrap">
                          {vpnAdminConfig.routerCommands?.join("\n")}
                        </pre>
                      </div>
                      <div className="bg-zinc-950 border border-zinc-700/50 rounded-lg p-4 max-h-52 overflow-auto">
                        <pre className="text-green-400 font-mono text-xs whitespace-pre-wrap">
                          {vpnAdminConfig.config}
                        </pre>
                      </div>
                      <Button onClick={downloadVpnConfig} className="w-full gap-2">
                        <Download className="w-4 h-4" /> Download .conf
                      </Button>
                    </>
                  )}
                </>
              ) : vpnModal.noServer ? (
                <div className="bg-amber-500/10 border border-amber-500/30 rounded-lg p-4">
                  <p className="text-amber-300 text-sm font-medium mb-2">No remote access configured</p>
                  <p className="text-amber-400/80 text-xs">
                    Create a WireGuard tunnel for this router in the <strong>WireGuard / NAT</strong> tab, then open Remote Winbox again.
                    Alternatively add an SSTP server under Settings &gt; General &gt; Remote Access VPN.
                  </p>
                </div>
              ) : (
                <>
                  <div className="bg-blue-500/10 border border-blue-500/30 rounded-lg p-4">
                    <p className="text-blue-300 text-sm font-medium mb-1">SSTP VPN Client</p>
                    <p className="text-blue-400/80 text-xs">
                      Establishes a secure tunnel from the router to your VPN server, enabling remote Winbox access even through NAT and firewalls.
                    </p>
                  </div>

                  {vpnUrlError && (
                    <div className="bg-amber-500/10 border border-amber-500/30 rounded-lg p-3">
                      <p className="text-amber-300 text-xs">{vpnUrlError}</p>
                    </div>
                  )}

                  <div className="bg-zinc-800/50 rounded-lg p-4">
                    <p className="text-zinc-400 text-xs mb-2 font-medium">INSTRUCTIONS</p>
                    <ol className="text-zinc-300 text-sm space-y-1 list-decimal pl-4">
                      <li>Copy the command</li>
                      <li>Paste it into your router&apos;s terminal</li>
                      <li>Press Enter</li>
                    </ol>
                  </div>

                  <pre className="bg-zinc-950 border border-zinc-700/50 rounded-lg p-4 text-sm text-green-400 font-mono overflow-x-auto whitespace-pre-wrap">
                    {getVpnCommand()}
                  </pre>

                  <Button onClick={copyVpnCmd} disabled={Boolean(vpnUrlError)} className="gap-2 w-full">
                    {vpnCopied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                    {vpnCopied ? "Copied!" : "Copy Command"}
                  </Button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
