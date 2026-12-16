/**
 * API Routes for: Prepaid Wallet, Map View, Auto Backup
 */

const express = require("express");
const router = express.Router();
const mapRouter = express.Router();
const multer = require("multer");
const { v4: uuidv4 } = require("uuid");
const walletStore = require("../db/walletStore");
const backupStore = require("../db/backupStore");
const billingData = require("../services/billingData");
const { triggerMessage } = require("./sms");
const { ROLES, requireRole } = require("../middleware/auth");

const memoryTowers = [];
const memoryTopologies = [];
const mapDb = () => (global.dbAvailable ? global.db : null);
const mapTenantId = (req) => req.user?.tenant_id || "00000000-0000-0000-0000-000000000001";

mapRouter.use((req, res, next) => {
  if (!req.user) {return res.status(401).json({ error: "Authentication required" });}
  const allowed = [ROLES.ADMIN, ROLES.STAFF, ROLES.TECHNICIAN, ROLES.RESELLER];
  if (!allowed.includes(req.user.role)) {
    return res.status(403).json({ error: "Insufficient permissions" });
  }
  next();
});

// Configure multer for file uploads
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB limit
  },
});

// ═══════════════════════════════════════
// PREPAID WALLET
// ═══════════════════════════════════════

router.get("/wallet/all", async (req, res) => {
  await walletStore.autoSetRatesFromPlans();
  res.json(await walletStore.getAllWallets());
});

router.get("/wallet/:customerId", async (req, res) => {
  const wallet = await walletStore.getWallet(req.params.customerId);
  const transactions = await walletStore.getTransactions(req.params.customerId);

  if (!wallet) {
    // Create wallet if doesn't exist
    const newWallet = await walletStore.topUp(req.params.customerId, 0);
    return res.json({ wallet: newWallet.wallet, transactions: [] });
  }

  res.json({ wallet, transactions });
});

router.post("/wallet/:customerId/topup", async (req, res) => {
  const { amount, method = "mpesa", reference } = req.body;
  if (!amount || parseFloat(amount) <= 0)
    {return res.status(400).json({ error: "Invalid amount" });}

  const result = await walletStore.topUp(
    req.params.customerId,
    parseFloat(amount),
    method,
    reference,
  );

  // Send confirmation SMS/WhatsApp
  const customer = await billingData.getCustomerById(req.params.customerId);
  if (customer?.phone) {
    triggerMessage("payment_received", {
      customer,
      payment: { reference: reference || result.transaction.id },
      invoice: { total: amount, paid_amount: amount },
    }).catch((e) => console.error("triggerMessage failed:", e?.message || e));
  }

  res.json(result);
});

router.post("/wallet/:customerId/set-rate", async (req, res) => {
  const { daily_rate } = req.body;
  if (!daily_rate || parseFloat(daily_rate) <= 0)
    {return res.status(400).json({ error: "Invalid rate" });}

  const wallet = await walletStore.setDailyRate(
    req.params.customerId,
    parseFloat(daily_rate),
  );
  if (!wallet) {return res.status(404).json({ error: "Wallet not found" });}

  res.json(wallet);
});

router.post("/wallet/daily-run", async (req, res) => {
  const results = await walletStore.runDailyDeductions();
  res.json(results);
});

// ═══════════════════════════════════════
// MAP / GIS
// ═══════════════════════════════════════

mapRouter.get("/map/data", async (req, res) => {
  try {
    const db = global.dbAvailable ? global.db : require("../db/memory");
    const billing = require("../db/billingStore");
    const walletStore = require("../db/walletStore");

    // Get branches from database or fallback to in-memory
    let branches = [];
    if (global.dbAvailable) {
      const branchResult = await db.query(
        `SELECT b.*,
          (SELECT COUNT(*) FROM customers c WHERE c.branch_id::text = b.id) AS customer_count,
          (SELECT COUNT(*) FROM subscriptions s JOIN customers c ON c.id = s.customer_id
           WHERE c.branch_id::text = b.id AND s.status = 'active') AS live_active_pppoe
         FROM branches b ORDER BY b.name`,
      );
      branches = branchResult.rows.map((b) => ({
        id: b.id,
        name: b.name,
        type: "branch",
        lat: parseFloat(b.lat),
        lng: parseFloat(b.lng),
        city: b.city,
        status: b.status,
        active_pppoe: Number(b.live_active_pppoe || 0),
        customers: Number(b.customer_count || 0),
        online_routers: b.online_routers || 0,
        total_routers: b.total_routers || 0,
      }));
    } else {
      const multiStore = require("../db/multiFeatureStore");
      const rawBranches = await multiStore.getBranches();
      branches = rawBranches.map((b) => ({
        id: b.id,
        name: b.name,
        type: "branch",
        lat: b.lat || null,
        lng: b.lng || null,
        city: b.city,
        status: b.status,
        active_pppoe: b.active_pppoe || 0,
        online_routers: b.online_routers || 0,
        total_routers: b.total_routers || 0,
      }));
    }

    // Get customers with coordinates
    let customers = [];
    if (global.dbAvailable) {
      const customerResult = await db.query(
        `SELECT c.id, c.name, c.lat, c.lng, c.phone, c.status, c.branch_id,
         s.plan_id, s.status as sub_status, s.throttled
         FROM customers c
         LEFT JOIN subscriptions s ON s.customer_id = c.id AND s.status = 'active'
         WHERE c.lat IS NOT NULL AND c.lng IS NOT NULL`,
      );

      const plans = await db.query("SELECT id, name FROM service_plans");
      const planMap = new Map(plans.rows.map((p) => [p.id, p.name]));

      customers = customerResult.rows.map((c) => ({
        id: c.id,
        name: c.name,
        type: "customer",
        lat: parseFloat(c.lat),
        lng: parseFloat(c.lng),
        status:
          c.status === "suspended"
            ? "suspended"
            : c.throttled
              ? "throttled"
              : "active",
        phone: c.phone,
        plan: c.plan_id ? planMap.get(c.plan_id) : null,
        branch_id: c.branch_id,
      }));
    } else {
      const allCustomers = await billingData.listCustomers();
      const allSubscriptions = await billingData.listSubscriptions();
      const allPlans = await billingData.listPlans();

      customers = await Promise.all(
        allCustomers.map(async (c) => {
          const sub = allSubscriptions.find(
            (s) => s.customer_id === c.id && s.status === "active",
          );
          const wallet = await walletStore.getWallet(c.id);
          const isSuspended =
            sub?.status === "suspended" || wallet?.status === "suspended";
          const isThrottled = sub?.throttled;
          const plan = sub?.plan_id ? allPlans.find((p) => p.id === sub.plan_id) : null;

          return {
            id: c.id,
            name: c.name,
            type: "customer",
            lat: c.lat || null,
            lng: c.lng || null,
            status: isSuspended
              ? "suspended"
              : isThrottled
                ? "throttled"
                : "active",
            phone: c.phone,
            plan: plan?.name || null,
            branch_id: c.branch_id,
          };
        }),
      );
    }

    // Towers (infrastructure)
    let towers = [];
    try {
      const towerResult = await db.query(
        "SELECT * FROM towers ORDER BY name"
      );
      towers = towerResult.rows.map(t => ({
        id: t.id, name: t.name, type: "tower",
        lat: parseFloat(t.lat), lng: parseFloat(t.lng),
        height: t.height, coverage_radius: t.coverage_radius || 5000,
        customer_count: t.customer_count || 0,
      }));
    } catch(e) { towers = []; }

    // Calculate center point from all locations
    const allLats = [
      ...branches.map((b) => b.lat),
      ...customers.map((c) => c.lat),
      ...towers.map((t) => t.lat),
    ];
    const allLngs = [
      ...branches.map((b) => b.lng),
      ...customers.map((c) => c.lng),
      ...towers.map((t) => t.lng),
    ];
    const validLats = allLats.filter((v) => Number.isFinite(v));
    const validLngs = allLngs.filter((v) => Number.isFinite(v));
    const centerLat = validLats.length > 0
      ? validLats.reduce((a, b) => a + b, 0) / validLats.length
      : 0;
    const centerLng = validLngs.length > 0
      ? validLngs.reduce((a, b) => a + b, 0) / validLngs.length
      : 0;
    const bounds = validLats.length > 0 && validLngs.length > 0
      ? [
          [Math.min(...validLats), Math.min(...validLngs)],
          [Math.max(...validLats), Math.max(...validLngs)],
        ]
      : null;

    res.json({
      branches, customers, towers,
      center: [centerLat, centerLng],
      zoom: validLats.length > 0 ? 10 : 2,
      bounds,
    });
  } catch (e) {
    console.error("Map data error:", e);
    res.status(500).json({ error: e.message });
  }
});

mapRouter.put("/map/customer/:id", async (req, res) => {
  try {
    const { lat, lng } = req.body || {};
    const existing = await billingData.getCustomerById(req.params.id);
    if (!existing) {return res.status(404).json({ error: "Customer not found" });}

    if (lat === null || lng === null || lat === "" || lng === "") {
      if (global.db) {
        await global.db.query(
          "UPDATE customers SET lat = NULL, lng = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
          [req.params.id],
        );
      } else {
        await billingData.updateCustomer(req.params.id, { lat: null, lng: null });
      }
      return res.json(await billingData.getCustomerById(req.params.id));
    }

    const latitude = Number(lat);
    const longitude = Number(lng);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
        latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
      return res.status(400).json({ error: "Valid lat and lng are required" });
    }
    const customer = await billingData.updateCustomer(req.params.id, { lat: latitude, lng: longitude });
    if (!customer) {return res.status(404).json({ error: "Customer not found" });}
    res.json(customer);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

function validMapPoint(lat, lng) {
  const a = Number(lat);
  const b = Number(lng);
  return Number.isFinite(a) && Number.isFinite(b) && a >= -90 && a <= 90 && b >= -180 && b <= 180;
}

mapRouter.get("/map/towers", async (req, res) => {
  try {
    const db = mapDb();
    if (!db) {return res.json(memoryTowers);}
    const result = await db.query("SELECT * FROM towers ORDER BY name");
    res.json(result.rows);
  } catch (e) {res.status(500).json({ error: e.message });}
});

mapRouter.post("/map/towers", async (req, res) => {
  try {
    const { name, lat, lng, height, coverage_radius, status } = req.body || {};
    if (!name || !validMapPoint(lat, lng)) {
      return res.status(400).json({ error: "name, valid lat and lng are required" });
    }
    const values = [name, Number(lat), Number(lng), height || null, coverage_radius || 5000, status || "active", mapTenantId(req)];
    const db = mapDb();
    if (!db) {
      const tower = { id: uuidv4(), name, lat: Number(lat), lng: Number(lng), height: height || null, coverage_radius: coverage_radius || 5000, status: status || "active", tenant_id: values[6] };
      memoryTowers.push(tower);
      return res.status(201).json(tower);
    }
    const result = await db.query(
      `INSERT INTO towers (name, lat, lng, height, coverage_radius, status, tenant_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`, values,
    );
    res.status(201).json(result.rows[0]);
  } catch (e) {res.status(500).json({ error: e.message });}
});

mapRouter.put("/map/towers/:id", async (req, res) => {
  try {
    const db = mapDb();
    const current = db
      ? (await db.query("SELECT * FROM towers WHERE id = $1", [req.params.id])).rows[0]
      : memoryTowers.find((t) => t.id === req.params.id);
    if (!current) {return res.status(404).json({ error: "Tower not found" });}
    const merged = { ...current, ...(req.body || {}), id: current.id };
    if (!validMapPoint(merged.lat, merged.lng)) {
      return res.status(400).json({ error: "Valid lat and lng are required" });
    }
    if (!db) {
      Object.assign(current, merged);
      return res.json(current);
    }
    const result = await db.query(
      `UPDATE towers SET name=$1, lat=$2, lng=$3, height=$4, coverage_radius=$5, status=$6
       WHERE id=$7 RETURNING *`,
      [merged.name, Number(merged.lat), Number(merged.lng), merged.height || null,
       merged.coverage_radius || 5000, merged.status || "active", current.id],
    );
    res.json(result.rows[0]);
  } catch (e) {res.status(500).json({ error: e.message });}
});

mapRouter.delete("/map/towers/:id", async (req, res) => {
  try {
    const db = mapDb();
    if (!db) {
      const idx = memoryTowers.findIndex((t) => t.id === req.params.id);
      if (idx === -1) {return res.status(404).json({ error: "Tower not found" });}
      memoryTowers.splice(idx, 1);
      return res.json({ success: true });
    }
    const result = await db.query("DELETE FROM towers WHERE id = $1 RETURNING id", [req.params.id]);
    if (result.rows.length === 0) {return res.status(404).json({ error: "Tower not found" });}
    res.json({ success: true });
  } catch (e) {res.status(500).json({ error: e.message });}
});

mapRouter.get("/map/topologies", async (req, res) => {
  try {
    const db = mapDb();
    if (!db) {return res.json(memoryTopologies);}
    const result = await db.query("SELECT id, name, updated_at FROM network_topologies ORDER BY updated_at DESC");
    res.json(result.rows);
  } catch (e) {res.status(500).json({ error: e.message });}
});

mapRouter.get("/map/topologies/:id", async (req, res) => {
  try {
    const db = mapDb();
    const topology = db
      ? (await db.query("SELECT * FROM network_topologies WHERE id = $1", [req.params.id])).rows[0]
      : memoryTopologies.find((t) => t.id === req.params.id);
    if (!topology) {return res.status(404).json({ error: "Topology not found" });}
    res.json(topology);
  } catch (e) {res.status(500).json({ error: e.message });}
});

mapRouter.post("/map/topologies", async (req, res) => {
  try {
    const { name, data } = req.body || {};
    if (!name || !data) {return res.status(400).json({ error: "name and data are required" });}
    const db = mapDb();
    if (!db) {
      const topology = { id: uuidv4(), name, data, tenant_id: mapTenantId(req), updated_at: new Date().toISOString() };
      memoryTopologies.push(topology);
      return res.status(201).json(topology);
    }
    const result = await db.query(
      `INSERT INTO network_topologies (name, data, tenant_id) VALUES ($1, $2::jsonb, $3) RETURNING *`,
      [name, JSON.stringify(data), mapTenantId(req)],
    );
    res.status(201).json(result.rows[0]);
  } catch (e) {res.status(500).json({ error: e.message });}
});

mapRouter.put("/map/topologies/:id", async (req, res) => {
  try {
    const { name, data } = req.body || {};
    const db = mapDb();
    if (!db) {
      const topology = memoryTopologies.find((t) => t.id === req.params.id);
      if (!topology) {return res.status(404).json({ error: "Topology not found" });}
      if (name) topology.name = name;
      if (data) topology.data = data;
      topology.updated_at = new Date().toISOString();
      return res.json(topology);
    }
    const existing = (await db.query("SELECT * FROM network_topologies WHERE id = $1", [req.params.id])).rows[0];
    if (!existing) {return res.status(404).json({ error: "Topology not found" });}
    const result = await db.query(
      `UPDATE network_topologies SET name=$1, data=$2::jsonb, updated_at=CURRENT_TIMESTAMP WHERE id=$3 RETURNING *`,
      [name || existing.name, JSON.stringify(data || existing.data), req.params.id],
    );
    res.json(result.rows[0]);
  } catch (e) {res.status(500).json({ error: e.message });}
});

mapRouter.delete("/map/topologies/:id", async (req, res) => {
  try {
    const db = mapDb();
    if (!db) {
      const idx = memoryTopologies.findIndex((t) => t.id === req.params.id);
      if (idx === -1) {return res.status(404).json({ error: "Topology not found" });}
      memoryTopologies.splice(idx, 1);
      return res.json({ success: true });
    }
    const result = await db.query("DELETE FROM network_topologies WHERE id=$1 RETURNING id", [req.params.id]);
    if (result.rows.length === 0) {return res.status(404).json({ error: "Topology not found" });}
    res.json({ success: true });
  } catch (e) {res.status(500).json({ error: e.message });}
});

// ═══════════════════════════════════════
// AUTO BACKUP
// ═══════════════════════════════════════

router.get("/backup/schedules", async (req, res) => {
  res.json(await backupStore.getAllSchedules());
});

router.get("/backup/schedules/:id", async (req, res) => {
  const schedule = await backupStore.getSchedule(req.params.id);
  if (!schedule) {return res.status(404).json({ error: "Schedule not found" });}
  res.json(schedule);
});

router.post("/backup/schedules", async (req, res) => {
  const schedule = await backupStore.createSchedule(req.body);
  res.status(201).json(schedule);
});

router.put("/backup/schedules/:id", async (req, res) => {
  const schedule = await backupStore.updateSchedule(req.params.id, req.body);
  if (!schedule) {return res.status(404).json({ error: "Schedule not found" });}
  res.json(schedule);
});

router.delete("/backup/schedules/:id", async (req, res) => {
  const schedule = await backupStore.deleteSchedule(req.params.id);
  if (!schedule) {return res.status(404).json({ error: "Schedule not found" });}
  res.json({ message: "Schedule deleted" });
});

router.post("/backup/schedules/:id/run", async (req, res) => {
  const result = await backupStore.runBackup(req.params.id);
  require('../services/opsAlertService').recordBackup(
    req.params.id, result.success, result.message,
  ).catch(() => {});
  res.json(result);
});

// Full PostgreSQL logical backup. Stored alongside router config backups so
// one restore page covers both parts of the system.
router.post("/backup/database", requireRole(ROLES.ADMIN), async (req, res) => {
  try {
    const { execFile } = require("child_process");
    const { promisify } = require("util");
    const execFileAsync = promisify(execFile);
    const { v4: uuidv4 } = require("uuid");

    const args = [
      "-h", process.env.DB_HOST || "postgres",
      "-p", String(process.env.DB_PORT || 5432),
      "-U", process.env.DB_USER || "postgres",
      "-d", process.env.DB_NAME || "mikrotik_config_builder",
      "--no-owner", "--no-privileges",
    ];
    const { stdout } = await execFileAsync("pg_dump", args, {
      env: { ...process.env, PGPASSWORD: process.env.DB_PASSWORD || "" },
      maxBuffer: 512 * 1024 * 1024,
      timeout: 300000,
    });
    if (!stdout || !stdout.includes("CREATE TABLE")) {
      throw new Error("pg_dump produced an empty or invalid dump");
    }
    const id = uuidv4();
    const db = global.dbAvailable ? global.db : null;
    if (!db) throw new Error("PostgreSQL storage unavailable");
    const result = await db.query(
      `INSERT INTO backups (id, schedule_id, device_name, ip_address, config_content, file_size, status, error, created_at)
       VALUES ($1, NULL, $2, $3, $4, $5, 'success', NULL, NOW()) RETURNING *`,
      [id, "PostgreSQL database backup", process.env.DB_HOST || "postgres",
       stdout, Buffer.byteLength(stdout, "utf8")],
    );
    res.json({ success: true, backup: result.rows[0] });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

router.post("/backup/run-all", async (req, res) => {
  const results = await backupStore.runAllBackups();
  require('../services/opsAlertService').recordBackup(
    'all schedules', results.failed === 0,
    results.errors?.map((item) => `${item.schedule}: ${item.error}`).join('; '),
  ).catch(() => {});
  res.json(results);
});

router.get("/backup/backups", async (req, res) => {
  const backups = await backupStore.getBackups(
    req.query.schedule_id,
    parseInt(req.query.limit) || 50,
  );
  res.json(backups);
});

router.get("/backup/backups/:id", async (req, res) => {
  const content = await backupStore.getBackupContent(req.params.id);
  if (!content) {return res.status(404).json({ error: "Backup not found" });}
  res.json(content);
});

router.post("/backup/upload", upload.single("file"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No file uploaded" });
  }

  const file = req.file;

  // Read file content
  const content = file.buffer.toString("utf-8");

  // Create backup entry
  const backup = await backupStore.createUploadedBackup({
    device_name: file.originalname.replace(/\.(rsc|backup)$/, ""),
    ip_address: "uploaded",
    config_content: content,
    file_size: file.size,
    status: "success",
  });

  res.json(backup);
});

router.post("/backup/restore/:id", async (req, res) => {
  const { target_ip, target_port, target_username, target_password } = req.body;

  if (!target_ip || !target_username || !target_password) {
    return res.status(400).json({ error: "Missing required fields" });
  }

  try {
    const backup = await backupStore.getBackupContent(req.params.id);
    if (!backup) {
      return res.status(404).json({ error: "Backup not found" });
    }

    const scriptText = backup.content || "";
    
    // Import deployer to validate script
    const mikrotikDeployer = require("../services/mikrotikDeployer");
    const validation = mikrotikDeployer.validateScript(scriptText);
    if (!validation.valid) {
      return res.status(400).json({ 
        error: "Script validation failed due to safety checks", 
        errors: validation.errors 
      });
    }

    const port = Number(target_port) || 8728;
    let result = { success: false, error: "Unsupported port or protocol" };

    if (port === 22 || port === 2222) {
      // SSH protocol
      const mikrotikSSH = require("../services/mikrotikSSH");
      const connection = await mikrotikSSH.createConnection({
        host: target_ip,
        port,
        username: target_username,
        password: target_password,
      });
      try {
        result = await mikrotikSSH.executeScript(connection.id, scriptText);
      } finally {
        await mikrotikSSH.removeConnection(connection.id).catch(() => {});
      }
    } else if (port === 80 || port === 443 || port === 8080) {
      // REST API protocol
      const mikrotikRest = require("../services/mikrotikRest");
      const connection = mikrotikRest.createConnection({
        host: target_ip,
        port,
        username: target_username,
        password: target_password,
        useSSL: port === 443,
      });
      try {
        result = await mikrotikRest.executeScript(connection.id, scriptText);
      } finally {
        mikrotikRest.removeConnection(connection.id);
      }
    } else if (port === 8728 || port === 8729) {
      // RouterOS API protocol
      const routerConnectionManager = require("../services/routerConnectionManager");
      const device = {
        ip_address: target_ip,
        api_port: port,
        username: target_username,
        password: target_password,
        connection_type: port === 8729 ? "api-ssl" : "api",
      };
      
      const scriptName = `restore_${Date.now()}`;
      try {
        await routerConnectionManager.executeCommand(device, "/system/script/add", {
          name: scriptName,
          source: scriptText,
        });
        
        await routerConnectionManager.executeCommand(device, "/system/script/run", {
          number: scriptName,
        });
        
        result = { success: true };
      } catch (err) {
        result = { success: false, error: err.message };
      } finally {
        await routerConnectionManager.executeCommand(device, "/system/script/remove", {
          numbers: scriptName,
        }).catch(() => {});
      }
    }

    if (result.success) {
      return res.json({ 
        message: "Backup script restored successfully", 
        backup_id: req.params.id,
        details: result
      });
    } else {
      return res.status(500).json({ 
        error: result.error || "Failed to execute restore script", 
        details: result 
      });
    }
  } catch (error) {
    console.error("Backup restoration error:", error);
    return res.status(500).json({ error: error.message });
  }
});

router.mapRouter = mapRouter;
module.exports = router;
