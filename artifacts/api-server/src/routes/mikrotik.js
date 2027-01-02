const express = require('express');
const router = express.Router();
const db = global.db || require('../db/memory');
const { v4: uuidv4 } = require('uuid');
const billing = require('../services/billingData');
const { encrypt, decrypt } = require('../utils/encryption');
const { requirePermission, requireRole, ROLES } = require('../middleware/auth');

// The admin Router page uses routers.id, while these endpoints operate on
// mikrotik_connections.id. Resolve either form to the connection id.
async function resolveConnectionId(id) {
  try {
    const direct = await db.query('SELECT id FROM mikrotik_connections WHERE id = $1', [id]);
    if (direct.rows.length) {return id;}
    const linked = await db.query(
      'SELECT linked_mikrotik_connection_id FROM routers WHERE id = $1',
      [id],
    );
    return linked.rows[0]?.linked_mikrotik_connection_id || id;
  } catch {
    return id;
  }
}

function toSafeConnection(connection) {
  if (!connection) {return null;}
  return {
    id: connection.id,
    name: connection.name,
    ip_address: connection.ip_address,
    api_port: connection.api_port,
    ssh_port: connection.ssh_port,
    username: connection.username,
    connection_type: connection.connection_type,
    use_tunnel: connection.use_tunnel,
    tunnel_host: connection.tunnel_host,
    tunnel_port: connection.tunnel_port,
    tunnel_username: connection.tunnel_username,
    wireguard_tunnel_ip: connection.wireguard_tunnel_ip,
    wireguard_public_key: connection.wireguard_public_key,
    wireguard_interface_name: connection.wireguard_interface_name,
    is_online: connection.is_online,
    last_seen: connection.last_seen,
    created_at: connection.created_at,
    updated_at: connection.updated_at,
  };
}

function normalizeRouterAddress(value) {
  let host = String(value || "").trim();
  if (!host) {
    return "";
  }
  host = host.replace(/^[a-z]+:\/\//i, "").split("/")[0].trim();
  return host.startsWith("[") && host.endsWith("]")
    ? host.slice(1, -1)
    : host;
}

function describeConnectionError(error) {
  if (!error) {
    return "Unknown MikroTik connection error";
  }
  return [
    error.message,
    error.code,
    error.errno,
    error.syscall,
    error.address,
    error.port,
  ]
    .filter((value) => value !== undefined && value !== null && String(value).trim() !== "")
    .map(String)
    .filter((value, index, values) => values.indexOf(value) === index)
    .join(" | ") || "Unknown MikroTik connection error";
}

// Get all connections
router.get('/', async (req, res) => {
  try {
    const result = await db.query('SELECT id, name, ip_address, api_port, ssh_port, username, connection_type, use_tunnel, tunnel_host, tunnel_port, tunnel_username, is_online, last_seen, created_at, updated_at FROM mikrotik_connections');
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create connection
router.post('/', async (req, res) => {
  try {
    const { name, ip_address, api_port, ssh_port, username, password, connection_type, use_tunnel, tunnel_host, tunnel_port, tunnel_username, tunnel_password } = req.body;
    const id = uuidv4();
    const encryptedPassword = encrypt(password);
    const encryptedTunnelPassword = use_tunnel && tunnel_password ? encrypt(tunnel_password) : null;

    const result = await db.query(
      `INSERT INTO mikrotik_connections (id, name, ip_address, api_port, ssh_port, username, password_encrypted, connection_type, use_tunnel, tunnel_host, tunnel_port, tunnel_username, tunnel_password_encrypted)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id, name, ip_address, api_port, ssh_port, username, connection_type, use_tunnel, tunnel_host, tunnel_port, tunnel_username, created_at`,
      [id, name, ip_address, api_port || 8728, ssh_port || 22, username, encryptedPassword, connection_type || 'api', use_tunnel || false, tunnel_host, tunnel_port || 22, tunnel_username, encryptedTunnelPassword]
    );

    res.status(201).json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update connection
router.put('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const {
      name,
      ip_address,
      api_port,
      ssh_port,
      username,
      password,
      connection_type,
      use_tunnel,
      tunnel_host,
      tunnel_port,
      tunnel_username,
      tunnel_password,
    } = req.body;

    const existingResult = await db.query('SELECT * FROM mikrotik_connections WHERE id = $1', [id]);
    if (existingResult.rows.length === 0) {
      return res.status(404).json({ error: 'Connection not found' });
    }

    const existing = existingResult.rows[0];
    const passwordEncrypted = password ? encrypt(password) : existing.password_encrypted;
    const tunnelPasswordEncrypted = tunnel_password
      ? encrypt(tunnel_password)
      : (use_tunnel ? existing.tunnel_password_encrypted : null);

    const result = await db.query(
      `UPDATE mikrotik_connections
       SET name = $1,
           ip_address = $2,
           api_port = $3,
           ssh_port = $4,
           username = $5,
           password_encrypted = $6,
           connection_type = $7,
           use_tunnel = $8,
           tunnel_host = $9,
           tunnel_port = $10,
           tunnel_username = $11,
           tunnel_password_encrypted = $12,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $13
       RETURNING id, name, ip_address, api_port, ssh_port, username, connection_type, use_tunnel, tunnel_host, tunnel_port, tunnel_username, is_online, last_seen, created_at, updated_at`,
      [
        name || existing.name,
        ip_address || existing.ip_address,
        api_port || existing.api_port,
        ssh_port || existing.ssh_port || 22,
        username || existing.username,
        passwordEncrypted,
        connection_type || existing.connection_type || 'api',
        use_tunnel === undefined ? existing.use_tunnel : use_tunnel,
        use_tunnel === false ? null : (tunnel_host ?? existing.tunnel_host),
        use_tunnel === false ? 22 : (tunnel_port || existing.tunnel_port || 22),
        use_tunnel === false ? null : (tunnel_username ?? existing.tunnel_username),
        tunnelPasswordEncrypted,
        id,
      ]
    );

    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Categorize errors and return fix suggestions
function diagnoseConnectionError(error, config) {
  const msg = (error.message || '').toLowerCase();
  const port = config.connection_type === 'ssh' ? (config.ssh_port || 22) : (config.api_port || 8728);
  const protocol = config.connection_type === 'ssh' ? 'SSH' : 'API';

  if (msg.includes('timeout') || msg.includes('etimedout') || msg.includes('econnrefused') || msg.includes('enotfound') || msg.includes('ehostunreach') || msg.includes('econnreset')) {
    const fixes = [];
    if (config.connection_type !== 'ssh') {
      fixes.push('Run on the router: /ip service enable api  (or /ip service enable api-ssl for port 8729)');
      fixes.push(`Allow the port: /ip firewall filter add chain=input protocol=tcp dst-port=${port} src-address=<billing-server-ip> action=accept`);
      fixes.push(`Verify the router is reachable: ping ${config.ip_address} from this server`);
    } else {
      fixes.push('Run on the router: /ip service enable ssh');
      fixes.push(`Allow SSH: /ip firewall filter add chain=input protocol=tcp dst-port=${port} src-address=<billing-server-ip> action=accept`);
    }
    if (/^10\.|^172\.1[6-9]\.|^172\.2\d\.|^172\.3[0-1]\.|^192\.168\.|^100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\./.test(config.ip_address || '')) {
      fixes.push(`${config.ip_address} is a private/CGNAT IP. The router is behind NAT and cannot be reached directly.`);
      fixes.push('Set up a WireGuard tunnel: POST /api/cgnat-tunnel/create with { connectionId }');
      fixes.push('Or use the CGNAT Tunnel page in the UI to create a WireGuard tunnel automatically.');
    }
    return { category: 'unreachable', title: 'Router unreachable', description: `Could not reach ${config.ip_address}:${port} via ${protocol}. The router may be offline, the port may be blocked, or the IP may be wrong.`, fixes };
  }

  if (msg.includes('login') || msg.includes('auth') || msg.includes('credential') || msg.includes('denied') || msg.includes('invalid') || msg.includes('could not login') || msg.includes('not allowed')) {
    return { category: 'auth_failed', title: 'Authentication failed', description: `The ${protocol} login was rejected for user "${config.username}" on ${config.ip_address}.`, fixes: [
      `Verify the username and password are correct for ${config.ip_address}`,
      'Check the user group has API/SSH permissions: /user print detail',
      'Create a dedicated user: /user add name=api-billing group=full password=<strong-password>',
    ] };
  }

  if (msg.includes('ssl') || msg.includes('tls') || msg.includes('certificate') || msg.includes('unsafe legacy') || msg.includes('self signed')) {
    return { category: 'ssl_error', title: 'SSL/TLS error', description: `API-SSL connection to ${config.ip_address}:${port} failed due to a certificate or TLS issue.`, fixes: [
      'Install a certificate on the router: /certificate add name=local-cert common-name=<router-ip>',
      'For api-ssl, enable it: /ip service enable api-ssl',
      'Or use plain API (port 8728) on a trusted management network instead',
    ] };
  }

  if (msg.includes('decrypt') || msg.includes('encryption') || msg.includes('auth tag')) {
    return { category: 'encryption_error', title: 'Password decryption failed', description: 'The saved password could not be decrypted. The ENCRYPTION_KEY may have changed.', fixes: [
      'Re-enter the router password in the connection form and save again',
      'Ensure ENCRYPTION_KEY is stable across deployments',
    ] };
  }

  return { category: 'unknown', title: 'Connection failed', description: `${protocol} connection to ${config.ip_address}:${port} failed: ${error.message}`, fixes: [
    'Verify the router is powered on and accessible',
    'Confirm the correct IP, port, and connection type',
    'Check router services: /ip service print',
    `Try connecting manually: ssh admin@${config.ip_address}`,
  ] };
}

// Fast TCP reachability check (3s timeout, fails fast)
function checkTcpReachable(host, port, timeoutMs = 3000) {
  const net = require('net');
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => { socket.destroy(); resolve({ reachable: true }); });
    socket.on('timeout', () => { socket.destroy(); resolve({ reachable: false, reason: 'timeout' }); });
    socket.on('error', (err) => { socket.destroy(); resolve({ reachable: false, reason: err.code || err.message }); });
    socket.connect(port, host);
  });
}

// Test connection with fast TCP-first diagnostics
router.post('/test', async (req, res) => {
  const startTime = Date.now();
  const { ip_address, api_port, ssh_port, username, password, connection_type, use_tunnel, tunnel_host, tunnel_port, tunnel_username, tunnel_password } = req.body;
  const config = { ip_address, api_port, ssh_port, username, password, connection_type, use_tunnel, tunnel_host, tunnel_port, tunnel_username, tunnel_password };
  const diagnostics = { steps: [] };

  if (!ip_address || !username) {
    return res.json({ success: false, message: 'Router IP and username are required', diagnostics: { steps: [{ step: 'input_validation', status: 'failed', detail: 'Missing ip_address or username' }] } });
  }
  diagnostics.steps.push({ step: 'input_validation', status: 'passed' });

  // Proactively flag private/CGNAT addresses so the UI can recommend a tunnel
  // regardless of whether the connection attempt later succeeds or fails.
  const isPrivateOrCgnat = /^10\.|^172\.1[6-9]\.|^172\.2\d\.|^172\.3[0-1]\.|^192\.168\.|^100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\./.test(ip_address || '');
  const wgSubnetPrefix = (process.env.WG_TUNNEL_SUBNET || '10.200.0');
  const isTunnelIp = (ip_address || '').startsWith(wgSubnetPrefix + '.');
  diagnostics.cgnat = {
    isPrivateOrCgnat,
    isTunnelIp,
    recommendation: isTunnelIp
      ? 'This is a WireGuard tunnel IP — the router is reachable through the CGNAT tunnel.'
      : isPrivateOrCgnat
        ? 'This IP is in a private/CGNAT range. If the router is behind CGNAT, create a WireGuard tunnel on the CGNAT Tunnel tab.'
        : 'Public IP detected — a direct connection should work if the router is online.',
  };

  // Fast TCP check (3s) before slow API/SSH attempt
  const targetPort = connection_type === 'ssh' ? (ssh_port || 22) : (api_port || 8728);
  const tcpCheck = await checkTcpReachable(ip_address, targetPort);
  diagnostics.steps.push({
    step: 'tcp_reachability',
    status: tcpCheck.reachable ? 'passed' : 'failed',
    detail: tcpCheck.reachable ? `TCP ${ip_address}:${targetPort} reachable` : `TCP ${ip_address}:${targetPort} failed (${tcpCheck.reason})`,
  });

  if (!tcpCheck.reachable) {
    const diag = diagnoseConnectionError(new Error(tcpCheck.reason === 'timeout' ? 'ETIMEDOUT' : 'ECONNREFUSED'), config);
    return res.json({ success: false, message: `Could not reach ${ip_address}:${targetPort}`, diagnostics: { ...diagnostics, elapsed_ms: Date.now() - startTime }, diagnosis: diag });
  }

  // Authenticate (5s timeout)
  if (connection_type === 'ssh') {
    const sshService = require('../services/mikrotikSSH');
    try {
      if (use_tunnel) {
        return res.json({ success: false, message: 'SSH tunneling requires additional setup. Use VPN or direct SSH.', diagnostics: { ...diagnostics, elapsed_ms: Date.now() - startTime }, diagnosis: { category: 'tunnel_unsupported', title: 'SSH tunneling not fully supported', description: 'Jump-host SSH tunneling is basic. Use VPN for reliable remote access.', fixes: ['Set up WireGuard or IPsec VPN', 'Use the router VPN-side IP with the VPN/API profile'] } });
      }
      const connection = await sshService.createConnection({ host: ip_address, port: ssh_port || 22, username, password });
      const testResult = await sshService.testConnection(connection.id);
      await sshService.removeConnection(connection.id);
      diagnostics.steps.push({ step: 'authentication', status: 'passed', detail: 'SSH login successful' });
      res.json({ success: true, message: 'SSH connection successful', data: testResult.data, diagnostics: { ...diagnostics, elapsed_ms: Date.now() - startTime } });
    } catch (error) {
      const diag = diagnoseConnectionError(error, config);
      diagnostics.steps.push({ step: 'authentication', status: 'failed', detail: error.message });
      res.json({ success: false, message: error.message, diagnostics: { ...diagnostics, elapsed_ms: Date.now() - startTime }, diagnosis: diag });
    }
  } else {
    const routerConnectionManager = require('../services/routerConnectionManager');
    try {
      await routerConnectionManager.testConnection({ ip_address, api_port, connection_type, username, password });
      diagnostics.steps.push({ step: 'authentication', status: 'passed', detail: 'API login successful' });
      res.json({ success: true, message: 'API connection successful', diagnostics: { ...diagnostics, elapsed_ms: Date.now() - startTime } });
    } catch (error) {
      const diag = diagnoseConnectionError(error, config);
      diagnostics.steps.push({ step: 'authentication', status: 'failed', detail: error.message });
      res.json({ success: false, message: error.message, diagnostics: { ...diagnostics, elapsed_ms: Date.now() - startTime }, diagnosis: diag });
    }
  }
});

// Diagnose a saved connection (fetches from DB, tests, returns full report)
router.post('/:id/diagnose', async (req, res) => {
  const startTime = Date.now();
  try {
    const { id } = req.params;
    const connResult = await db.query('SELECT * FROM mikrotik_connections WHERE id = $1', [id]);
    if (connResult.rows.length === 0) {
      return res.status(404).json({ error: 'Connection not found' });
    }

    const conn = connResult.rows[0];
    const config = {
      ip_address: conn.ip_address, api_port: conn.api_port, ssh_port: conn.ssh_port,
      username: conn.username,
      password: require('../utils/encryption').decrypt(conn.password_encrypted),
      connection_type: conn.connection_type, use_tunnel: conn.use_tunnel,
      tunnel_host: conn.tunnel_host, tunnel_port: conn.tunnel_port, tunnel_username: conn.tunnel_username,
    };
    const diagnostics = { steps: [], connection: toSafeConnection(conn) };

    if (!config.password) {
      diagnostics.steps.push({ step: 'decryption', status: 'failed', detail: 'Saved password could not be decrypted. ENCRYPTION_KEY may have changed.' });
      return res.json({ success: false, message: 'Password decryption failed. Re-enter the password and save the connection again.', diagnostics: { ...diagnostics, elapsed_ms: Date.now() - startTime }, diagnosis: { category: 'encryption_error', title: 'Password decryption failed', description: 'The saved password could not be decrypted. This usually means the ENCRYPTION_KEY has changed.', fixes: ['Re-enter the router password in the connection form and save again', 'Ensure ENCRYPTION_KEY is stable across deployments'] } });
    }
    diagnostics.steps.push({ step: 'decryption', status: 'passed' });

    const targetPort = config.connection_type === 'ssh' ? (config.ssh_port || 22) : (config.api_port || 8728);
    const tcpCheck = await checkTcpReachable(config.ip_address, targetPort);
    diagnostics.steps.push({ step: 'tcp_reachability', status: tcpCheck.reachable ? 'passed' : 'failed', detail: tcpCheck.reachable ? `TCP ${config.ip_address}:${targetPort} reachable` : `TCP ${config.ip_address}:${targetPort} failed (${tcpCheck.reason})` });

    if (!tcpCheck.reachable) {
      const diag = diagnoseConnectionError(new Error(tcpCheck.reason === 'timeout' ? 'ETIMEDOUT' : 'ECONNREFUSED'), config);
      await db.query('UPDATE mikrotik_connections SET is_online = false, updated_at = CURRENT_TIMESTAMP WHERE id = $1', [id]);
      return res.json({ success: false, message: `Router at ${config.ip_address}:${targetPort} is not reachable`, diagnostics: { ...diagnostics, elapsed_ms: Date.now() - startTime }, diagnosis: diag });
    }

    const routerConnectionManager = require('../services/routerConnectionManager');
    try {
      await routerConnectionManager.testConnection(config);
      diagnostics.steps.push({ step: 'authentication', status: 'passed', detail: `${config.connection_type || 'api'} login successful` });
      await db.query('UPDATE mikrotik_connections SET is_online = true, last_seen = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1', [id]);
      res.json({ success: true, message: 'Connection healthy', diagnostics: { ...diagnostics, elapsed_ms: Date.now() - startTime } });
    } catch (error) {
      const diag = diagnoseConnectionError(error, config);
      diagnostics.steps.push({ step: 'authentication', status: 'failed', detail: error.message });
      await db.query('UPDATE mikrotik_connections SET is_online = false, updated_at = CURRENT_TIMESTAMP WHERE id = $1', [id]);
      res.json({ success: false, message: error.message, diagnostics: { ...diagnostics, elapsed_ms: Date.now() - startTime }, diagnosis: diag });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Push script to device
router.post('/push', async (req, res) => {
  try {
    const { connection_id, script, dry_run } = req.body;

    if (!connection_id || !String(script || "").trim()) {
      return res.status(400).json({ error: 'connection_id and script are required' });
    }

    if (String(script).length > 200000) {
      return res.status(413).json({ error: 'Script is too large to push (maximum 200,000 characters)' });
    }

    // Get connection details
    const conn = await db.query('SELECT * FROM mikrotik_connections WHERE id = $1', [connection_id]);
    if (conn.rows.length === 0) {
      return res.status(404).json({ error: 'Connection not found' });
    }

    const device = conn.rows[0];

    if (dry_run) {
      return res.json({ 
        success: true, 
        message: 'Dry run - script would be executed',
        script_length: script.length,
        lines: script.split('\n').length 
      });
    }

    const routerConnectionManager = require('../services/routerConnectionManager');
    try {
      const host = routerConnectionManager.resolveEffectiveConfig(device).ip_address;
      const result = await routerConnectionManager.executeScript(device, script, {
        name: `config-builder-${Date.now()}`,
      });
      await db.query(
        'UPDATE mikrotik_connections SET is_online = true, last_seen = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1',
        [connection_id],
      ).catch(() => {});
      require('../services/opsAlertService').recordRouterConfigPush(req, device.name || host, true).catch(() => {});
      res.json({ success: true, message: 'Script executed successfully on the router', host, result });
    } catch (error) {
      require('../services/opsAlertService').recordRouterConfigPush(req, device.name || connection_id, false, error.message).catch(() => {});
      res.status(502).json({ success: false, message: describeConnectionError(error), error: describeConnectionError(error) });
    }
  } catch (error) {
    res.status(500).json({ error: describeConnectionError(error) });
  }
});

// Delete connection (and all dependent records / alerts)
router.delete('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await db.query('SELECT id, name, ip_address FROM mikrotik_connections WHERE id = $1', [id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'Connection not found' });
    }
    await require('../services/deleteCleanup').cleanupRouter(existing.rows[0]);
    await db.query("UPDATE alerts SET status = 'resolved', resolved_at = NOW() WHERE status = 'open' AND connection_id = $1", [id]);
    await db.query('DELETE FROM routers WHERE linked_mikrotik_connection_id = $1', [id]);
    await db.query('DELETE FROM mikrotik_connections WHERE id = $1', [id]);

    res.json({ message: 'Connection deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Check connectivity for a specific connection
router.post('/:id/check', async (req, res) => {
  try {
    const { id } = req.params;
    const routerConnectivityService = require('../services/routerConnectivity');
    await routerConnectivityService.checkConnectionNow(id);
    
    // Get updated connection status
    const result = await db.query(
      'SELECT id, name, ip_address, is_online, last_seen FROM mikrotik_connections WHERE id = $1',
      [id]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Connection not found' });
    }
    
    res.json({ success: true, connection: result.rows[0] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get alerts for a specific connection
router.get('/:id/alerts', async (req, res) => {
  try {
    const { id } = req.params;
    const { status, limit = 50 } = req.query;
    
    let query = 'SELECT * FROM alerts WHERE connection_id = $1';
    const params = [id];
    
    if (status) {
      query += ' AND status = $2';
      params.push(status);
    }
    
    query += ' ORDER BY created_at DESC LIMIT $' + (params.length + 1);
    params.push(parseInt(limit));
    
    const result = await db.query(query, params);
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get all alerts (admin view)
router.get('/alerts/all', async (req, res) => {
  try {
    const { status, severity, type, limit = 100 } = req.query;

    let query = 'SELECT a.*, mc.name as connection_name, mc.ip_address FROM alerts a LEFT JOIN mikrotik_connections mc ON a.connection_id = mc.id WHERE 1=1';
    const params = [];
    
    if (status) {
      query += ` AND a.status = $${params.length + 1}`;
      params.push(status);
    }
    if (severity) {
      query += ` AND a.severity = $${params.length + 1}`;
      params.push(severity);
    }
    if (type) {
      query += ` AND a.alert_type = $${params.length + 1}`;
      params.push(type);
    }
    
    query += ' ORDER BY a.created_at DESC LIMIT $' + (params.length + 1);
    params.push(parseInt(limit));
    
    const result = await db.query(query, params);
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete multiple alerts at once (Alert Center selection / clear all)
router.post('/alerts/bulk-delete', requirePermission('network:write'), async (req, res) => {
  try {
    const deleteAll = req.body?.deleteAll === true;
    const filters = req.body?.filters || {};
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const validIds = [...new Set(ids.filter((id) => typeof id === 'string' && uuidPattern.test(id)))];
    if (!deleteAll && validIds.length === 0) {
      return res.status(400).json({ error: 'No alerts selected' });
    }

    const conds = [];
    const params = [];
    if (!deleteAll) {
      params.push(validIds);
      conds.push(`id = ANY($${params.length}::uuid[])`);
    } else {
      if (['open', 'acknowledged', 'resolved'].includes(filters.status)) {
        params.push(filters.status);
        conds.push(`status = $${params.length}`);
      }
      if (['critical', 'warning', 'info'].includes(filters.severity)) {
        params.push(filters.severity);
        conds.push(`severity = $${params.length}`);
      }
      if (filters.type && filters.type !== 'all') {
        params.push(filters.type);
        conds.push(`alert_type = $${params.length}`);
      }
      if (String(filters.search || '').trim()) {
        params.push(`%${String(filters.search).trim()}%`);
        conds.push(`(title ILIKE $${params.length} OR message ILIKE $${params.length})`);
      }
    }

    // Alerts have no tenant_id of their own: scope router-linked alerts to the
    // caller's tenant. System alerts (no connection) are shown to every tenant
    // by /alerts/all, so they can be cleared here too.
    if (!req.isSuperAdmin && req.tenantId) {
      params.push(req.tenantId);
      conds.push(`(connection_id IS NULL OR connection_id IN (
        SELECT id FROM mikrotik_connections WHERE tenant_id = $${params.length}
      ))`);
    } else if (!req.isSuperAdmin) {
      conds.push('false');
    }

    const query = `DELETE FROM alerts WHERE ${conds.join(' AND ')}`;
    const result = await db.query(query, params);
    res.json({ success: true, deleted: result.rowCount });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Acknowledge an alert
router.post('/alerts/:id/acknowledge', async (req, res) => {
  try {
    const { id } = req.params;
    const { userId } = req.body;
    
    const result = await db.query(
      'UPDATE alerts SET status = $1, acknowledged_by = $2, acknowledged_at = $3 WHERE id = $4 RETURNING *',
      ['acknowledged', userId, new Date().toISOString(), id]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Alert not found' });
    }
    
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Resolve an alert
router.post('/alerts/:id/resolve', async (req, res) => {
  try {
    const { id } = req.params;
    
    const result = await db.query(
      'UPDATE alerts SET status = $1, resolved_at = $2 WHERE id = $3 RETURNING *',
      ['resolved', new Date().toISOString(), id]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Alert not found' });
    }
    
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Read-only PPPoE diagnostics for troubleshooting client dial-in failures.
router.get('/:id/pppoe-servers', requireRole(ROLES.ADMIN), async (req, res) => {
  try {
    const manager = require('../services/routerConnectionManager');
    const [servers, radius, profiles, logs, interfaces, bridgePorts, vlans, addresses] = await Promise.all([
      manager.print(req.params.id, '/interface/pppoe-server/server',
        '.id,name,interface,disabled,authentication,profile,service-name,max-mtu,max-mru'),
      manager.print(req.params.id, '/radius', '.id,address,service,disabled,timeout'),
      manager.print(req.params.id, '/ppp/profile', '.id,name,local-address,remote-address,use-radius,auth-method'),
      manager.print(req.params.id, '/log', '.id,time,topics,message').catch(() => []),
      manager.print(req.params.id, '/interface', '.id,name,type,disabled,running,actual-mtu,mac-address').catch(() => []),
      manager.print(req.params.id, '/interface/bridge/port', '.id,interface,bridge,pvid,hVID,disabled').catch(() => []),
      manager.print(req.params.id, '/interface/vlan', '.id,name,interface,vlan-id,disabled').catch(() => []),
      manager.print(req.params.id, '/ip/address', '.id,address,interface,disabled').catch(() => []),
    ]);
    const relevantLogs = (Array.isArray(logs) ? logs : [])
      .filter((entry) => /ppp|radius|pppoe/i.test(String(entry.topics || '')))
      .slice(-60);
    res.json({
      servers, radius, profiles, logs: relevantLogs,
      interfaces, bridgePorts, vlans, addresses,
      logCount: Array.isArray(logs) ? logs.length : 0,
    });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// Add a PPPoE server directly (script execution can be slow on some routers).
router.post('/:id/pppoe-server', requireRole(ROLES.ADMIN), async (req, res) => {
  try {
    const manager = require('../services/routerConnectionManager');
    const iface = String(req.body?.interface || '').trim();
    if (!iface) {return res.status(400).json({ error: 'interface is required' });}
    await manager.executeCommand(req.params.id, '/interface/pppoe-server/server/add', {
      name: String(req.body?.name || `pppoe-${iface}`).slice(0, 64),
      interface: iface,
      'service-name': String(req.body?.service_name || 'pppoe-internet').slice(0, 64),
      disabled: 'no',
    });
    res.json({ success: true, status: 'created', interface: iface });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// Reboot the router. RouterOS drops the API connection as it goes down, so a
// connection error here is expected and treated as success.
router.post('/:id/reboot', requireRole(ROLES.ADMIN), async (req, res) => {
  try {
    const manager = require('../services/routerConnectionManager');
    const telegram = require('../services/telegramDirect');
    const connectionId = await resolveConnectionId(req.params.id);
    const nameRes = await db.query('SELECT name FROM mikrotik_connections WHERE id = $1', [connectionId]);
    const name = nameRes.rows[0]?.name || connectionId;
    try {
      await manager.executeCommand(connectionId, '/system/reboot', {});
    } catch (error) {
      if (!/closed|terminated|socket|econn|reset|timeout/i.test(error.message)) {
        throw error;
      }
    }
    await telegram.notify(`🔄 Router "${name}" reboot initiated by ${req.user?.email || 'admin'}. It will be offline briefly.`);
    setTimeout(async () => {
      try {
        await manager.executeCommand(connectionId, '/system/identity/print', {});
        await telegram.notify(`✅ Router "${name}" is back online after reboot.`);
      } catch {
        await telegram.notify(`⚠️ Router "${name}" has not responded 90s after reboot.`);
      }
    }, 90000).unref?.();
    res.json({ success: true, message: 'Router is rebooting' });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// Restart PPPoE access by dropping all active sessions. CPEs set to
// always-on will redial automatically with their current profile/plan.
router.post('/:id/restart-pppoe', requireRole(ROLES.ADMIN), async (req, res) => {
  try {
    const manager = require('../services/routerConnectionManager');
    const telegram = require('../services/telegramDirect');
    const connectionId = await resolveConnectionId(req.params.id);
    const nameRes = await db.query('SELECT name FROM mikrotik_connections WHERE id = $1', [connectionId]);
    const name = nameRes.rows[0]?.name || connectionId;
    const active = await manager.print(connectionId, '/ppp/active', '.id,name');
    let kicked = 0;
    for (const session of active) {
      try {
        await manager.executeCommand(connectionId, '/ppp/active/remove', {
          numbers: session['.id'] || session.name,
        });
        kicked += 1;
      } catch (error) {
        // Ignore sessions that disconnected between listing and removal.
      }
    }
    await telegram.notify(
      `🔄 PPPoE restarted on "${name}": ${kicked} session(s) disconnected by ${req.user?.email || 'admin'}. Waiting for redial.`,
    );
    setTimeout(async () => {
      try {
        const after = await manager.print(connectionId, '/ppp/active', '.id,name');
        if (after.length > 0) {
          await telegram.notify(`✅ PPPoE sessions are back on "${name}" (${after.length} active).`);
        } else {
          await telegram.notify(`⚠️ No PPPoE sessions on "${name}" 4 minutes after restart — check the CPE.`);
        }
      } catch {
        await telegram.notify(`⚠️ Could not verify PPPoE sessions on "${name}" after restart.`);
      }
    }, 240000).unref?.();
    res.json({
      success: true,
      kicked,
      message: `${kicked} session(s) disconnected. Alerts have been sent.`,
    });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// Apply the customer's current plan/profile/credit to the live session in
// place — no disconnect, no waiting for the CPE to redial.
router.post('/:id/apply-now/:username', requireRole(ROLES.ADMIN), async (req, res) => {
  try {
    const subRes = await db.query(
      "SELECT * FROM subscriptions WHERE pppoe_username = $1 ORDER BY updated_at DESC LIMIT 1",
      [req.params.username],
    );
    const sub = subRes.rows[0];
    if (!sub) {return res.status(404).json({ error: 'Subscription not found' });}
    const expanded = await billing.getSubscriptionById(sub.id);
    if (!expanded) {return res.status(404).json({ error: 'Subscription not found' });}
    const provisioning = require('../services/mikrotikProvisioning');
    await provisioning.reconcileSubscription(expanded, { clearWall: true });
    const radiusSync = require('../services/radiusSync');
    if (await radiusSync.isRadiusEnabled()) {
      await radiusSync.reconcileRadiusUser(expanded).catch(() => {});
    }
    res.json({ success: true, message: 'Applied to the live session instantly' });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// Disconnect one customer's PPPoE session so it redials with fresh settings.
router.post('/:id/session/:username/disconnect', requireRole(ROLES.ADMIN), async (req, res) => {
  try {
    const manager = require('../services/routerConnectionManager');
    const connectionId = await resolveConnectionId(req.params.id);
    const active = await manager.print(connectionId, '/ppp/active', '.id,name');
    const session = active.find((s) => s.name === req.params.username);
    if (!session) {
      return res.status(404).json({ error: 'No active session for this user' });
    }
    await manager.executeCommand(connectionId, '/ppp/active/remove', {
      numbers: session['.id'] || session.name,
    });
    res.json({ success: true, message: `${req.params.username} disconnected` });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// Live router log viewer (newest first).
router.get('/:id/logs', requireRole(ROLES.ADMIN), async (req, res) => {
  try {
    const connectionId = await resolveConnectionId(req.params.id);
    const manager = require('../services/routerConnectionManager');
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit) || 100));
    const rows = await manager.executeCommandSafe(
      connectionId, '/log/print', { '.proplist': '.id,time,topics,message' }, [],
    );
    res.json({ logs: rows.slice(-limit).reverse() });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// Push all subscriptions, payment wall and RADIUS users to the router.
router.post('/:id/full-sync', requireRole(ROLES.ADMIN), async (req, res) => {
  try {
    const connectionId = await resolveConnectionId(req.params.id);
    const result = await require('../services/routerFullSync').fullSync(connectionId);
    res.json({ success: result.failed.length === 0, ...result });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// Router health / system resources.
router.get('/:id/health', requireRole(ROLES.ADMIN), async (req, res) => {
  try {
    const connectionId = await resolveConnectionId(req.params.id);
    const manager = require('../services/routerConnectionManager');
    const rows = await manager.print(connectionId, '/system/resource',
      '.id,uptime,cpu,cpu-load,free-memory,total-memory,free-hdd-space,total-hdd-space,version,board-name,architecture-name');
    const r = rows[0] || {};
    const pct = (free, total) => total > 0 ? Math.round((1 - free / total) * 100) : 0;
    res.json({
      uptime: r.uptime || null,
      cpu: r.cpu || null,
      cpu_load: r['cpu-load'] !== undefined ? Number(r['cpu-load']) : null,
      memory_total: Number(r['total-memory'] || 0),
      memory_free: Number(r['free-memory'] || 0),
      memory_used_pct: pct(Number(r['free-memory'] || 0), Number(r['total-memory'] || 0)),
      disk_total: Number(r['total-hdd-space'] || 0),
      disk_free: Number(r['free-hdd-space'] || 0),
      disk_used_pct: pct(Number(r['free-hdd-space'] || 0), Number(r['total-hdd-space'] || 0)),
      version: r.version || null,
      board_name: r['board-name'] || null,
      architecture: r['architecture-name'] || null,
    });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// IP pool capacity and usage.
router.get('/:id/pools', requireRole(ROLES.ADMIN), async (req, res) => {
  try {
    const connectionId = await resolveConnectionId(req.params.id);
    const manager = require('../services/routerConnectionManager');
    const pools = await manager.print(connectionId, '/ip/pool', '.id,name,ranges');
    const used = await manager.print(connectionId, '/ip/pool/used', '.id,address');
    const countByPool = {};
    for (const row of used) {
      const key = row.pool || row['.id'] || '';
      countByPool[key] = (countByPool[key] || 0) + 1;
    }
    const result = pools.map((p) => ({
      name: p.name,
      ranges: p.ranges || '',
      used: countByPool[p.name] || countByPool[p['.id']] || 0,
    }));
    res.json({ pools: result, total_used: used.length });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// Interface / port link state and traffic/error counters.
router.get('/:id/interfaces', requireRole(ROLES.ADMIN), async (req, res) => {
  try {
    const connectionId = await resolveConnectionId(req.params.id);
    const manager = require('../services/routerConnectionManager');
    const rows = await manager.print(connectionId, '/interface',
      '.id,name,type,mac-address,running,disabled,rx-byte,tx-byte,rx-packet,tx-packet,rx-error,tx-error,rx-drop,tx-drop,rx-bits-per-sec,tx-bits-per-sec');
    res.json({
      interfaces: rows.map((r) => ({
        name: r.name, type: r.type, mac: r['mac-address'],
        running: String(r.running) === 'true', disabled: String(r.disabled) === 'true',
        rx_bytes: Number(r['rx-byte'] || 0), tx_bytes: Number(r['tx-byte'] || 0),
        rx_packets: Number(r['rx-packet'] || 0), tx_packets: Number(r['tx-packet'] || 0),
        rx_errors: Number(r['rx-error'] || 0), tx_errors: Number(r['tx-error'] || 0),
        rx_drops: Number(r['rx-drop'] || 0), tx_drops: Number(r['tx-drop'] || 0),
        rx_bps: Number(r['rx-bits-per-sec'] || 0), tx_bps: Number(r['tx-bits-per-sec'] || 0),
      })),
    });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// Live PPPoE sessions with disconnect support.
router.get('/:id/sessions', requireRole(ROLES.ADMIN), async (req, res) => {
  try {
    const connectionId = await resolveConnectionId(req.params.id);
    const manager = require('../services/routerConnectionManager');
    const rows = await manager.print(
      connectionId, '/ppp/active', '.id,name,address,uptime,caller-id',
    ).catch(() => []);
    res.json({ sessions: rows });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// Fetch PPP secrets from MikroTik
router.get('/:id/ppp-secrets', async (req, res) => {
  try {
    const { id } = req.params;
    const routerRead = require('../services/routerRead');

    // Fetch PPP secrets
    const secrets = await routerRead.read(id, '/ppp/secret', null, req.query.force === '1');
    
    // Format the response
    const users = secrets.map(secret => ({
      name: secret.name,
      service: secret.service,
      profile: secret.profile,
      caller_id: secret['caller-id'],
      comment: secret.comment,
      disabled: secret.disabled === 'true',
      last_logged_in: secret['last-logged-out'],
      limit_bytes_in: secret['limit-bytes-in'],
      limit_bytes_out: secret['limit-bytes-out']
    }));
    
    res.json({ success: true, users });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Fetch Hotspot users from MikroTik
router.get('/:id/hotspot-users', async (req, res) => {
  try {
    const { id } = req.params;
    const routerRead = require('../services/routerRead');

    // Fetch Hotspot users
    const users = await routerRead.read(id, '/ip/hotspot/user', null, req.query.force === '1');
    
    // Format the response
    const hotspotUsers = users.map(user => ({
      name: user.name,
      profile: user.profile,
      mac_address: user['mac-address'],
      comment: user.comment,
      disabled: user.disabled === 'true',
      uptime: user.uptime,
      bytes_in: user['bytes-in'],
      bytes_out: user['bytes-out'],
      packets_in: user['packets-in'],
      packets_out: user['packets-out']
    }));
    
    res.json({ success: true, users: hotspotUsers });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Import MikroTik users as customers
router.post('/:id/import-users', async (req, res) => {
  try {
    const { id } = req.params;
    const { users, userType, plan_id, billing_cycle = 'monthly' } = req.body; // userType: 'ppp' or 'hotspot'
    
    if (!users || !Array.isArray(users)) {
      return res.status(400).json({ error: 'users array is required' });
    }

    if (userType === 'ppp' && !plan_id) {
      return res.status(400).json({ error: 'plan_id is required when importing PPP users into billing subscriptions' });
    }
    
    const connectionResult = await db.query(
      'SELECT id, name FROM mikrotik_connections WHERE id = $1',
      [id]
    );
    
    if (connectionResult.rows.length === 0) {
      return res.status(404).json({ error: 'Connection not found' });
    }
    
    const imported = [];
    const errors = [];
    const existingSubscriptions = await billing.listSubscriptions();
    const plan = plan_id ? await billing.getPlanById(plan_id) : null;
    
    for (const user of users) {
      try {
        const duplicateSub = existingSubscriptions.find((sub) =>
          sub.mikrotik_connection_id === id && sub.pppoe_username === user.name
        );

        if (duplicateSub) {
          errors.push({ user: user.name, error: 'Billing subscription already exists for this router user' });
          continue;
        }

        const customer = await billing.createCustomer({
          name: user.comment || user.name,
          email: '',
          phone: '',
          status: normalizeDisabled(user.disabled) ? 'inactive' : 'active',
          notes: `Imported from MikroTik ${userType} user on ${connectionResult.rows[0].name}`,
        });

        let subscription = null;
        if (userType === 'ppp') {
          subscription = await billing.createSubscription({
            customer_id: customer.id,
            plan_id,
            router_id: null,
            mikrotik_connection_id: id,
            pppoe_username: user.name,
            pppoe_password: '',
            pppoe_profile: user.profile || '',
            status: normalizeDisabled(user.disabled) ? 'suspended' : 'active',
            billing_cycle,
            auto_provision: true,
          });
        }

        imported.push({
          customer_id: customer.id,
          customer_name: customer.name,
          subscription_id: subscription?.id || null,
          username: user.name,
          plan_name: plan?.name || null,
          type: userType,
        });
      } catch (error) {
        errors.push({ user: user.name, error: error.message });
      }
    }
    
    res.json({ 
      success: true, 
      imported: imported.length, 
      importedUsers: imported,
      errors: errors.length,
      errorDetails: errors
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

function normalizeDisabled(value) {
  return value === true || value === 'true' || value === 'yes';
}

// ── FIRMWARE MANAGEMENT ─────────────────────────────────────────────────────
// All firmware operations run as RouterOS scripts because the API does not
// expose /system/package/update/check as a command on every RouterOS build.

async function routerScript(id, script, name) {
  const manager = require('../services/routerConnectionManager');
  return manager.executeScript(id, script, {
    name: name || `firmware-${Date.now()}`,
  });
}

async function readFirmware(id) {
  const manager = require('../services/routerConnectionManager');
  const errors = [];
  const safePrint = async (path, props) => {
    try {return await manager.print(id, path, props);}
    catch (error) {errors.push(`${path}: ${error.message}`); return [];}
  };

  const [resource, routerboard, packages, update] = await Promise.all([
    safePrint('/system/resource', '.proplist=version,board-name,model,uptime,architecture-name,free-hdd-space,total-hdd-space'),
    safePrint('/system/routerboard', '.proplist=model,board-name,version,current-firmware,upgrade-firmware,serial-number,firmware-type'),
    safePrint('/system/package', '.proplist=name,version,enabled'),
    safePrint('/system/package/update', '.proplist=status,installed-version,latest-version,channel'),
  ]);

  return {
    resource: resource[0] || null,
    routerboard: routerboard[0] || null,
    packages,
    update: update[0] || null,
    ...(errors.length ? { errors } : {}),
  };
}

// Verified against https://download.mikrotik.com for the mipsbe architecture.
const FIRMWARE_VERSIONS = [
  '7.25.3', '7.25.2', '7.25.1', '7.25',
  '7.24.2', '7.24.1', '7.24',
  '7.23.5', '7.23.4', '7.23.3', '7.23.2', '7.23.1', '7.23',
  '7.21.2', '7.20.2', '7.19.4', '7.15.3', '7.14.3', '6.49.10',
];

function compareVersions(a, b) {
  const parts = (v) => String(v || '').split('.').map((n) => parseInt(n, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const diff = (x[i] || 0) - (y[i] || 0);
    if (diff) {return diff;}
  }
  return 0;
}

router.get('/:id/firmware/versions', requireRole(ROLES.ADMIN), async (req, res) => {
  try {
    const firmware = await readFirmware(req.params.id);
    const installed = firmware.update?.['installed-version'] ||
      firmware.resource?.version || '';
    const versions = FIRMWARE_VERSIONS
      .filter((v) => compareVersions(v, installed) < 0)
      .map((version) => ({
        version,
        package: `routeros-${String(firmware.resource?.['architecture-name'] || 'mipsbe').toLowerCase()}-${version}.npk`,
        url: `https://download.mikrotik.com/routeros/${version}/routeros-${String(firmware.resource?.['architecture-name'] || 'mipsbe').toLowerCase()}-${version}.npk`,
      }));
    res.json({ success: true, installed, versions });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

router.get('/:id/firmware', requireRole(ROLES.ADMIN), async (req, res) => {
  try {
    res.json({ success: true, ...(await readFirmware(req.params.id)) });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

router.post('/:id/firmware/check', requireRole(ROLES.ADMIN), async (req, res) => {
  try {
    const before = await readFirmware(req.params.id);
    const freeBytes = Number(before.resource?.['free-hdd-space'] || 0);
    // /system package update check downloads .npk packages into /downloads;
    // on small-flash boards that can fill the router and break config writes.
    if (freeBytes > 0 && freeBytes < 12 * 1024 * 1024) {
      return res.json({
        success: true,
        skipped: true,
        message: `Update check skipped to protect flash: only ${(freeBytes / 1048576).toFixed(1)} MiB free. Showing cached version info.`,
        ...before,
      });
    }
    await routerScript(req.params.id, '/system package update check', `fw-check-${Date.now()}`);
    await new Promise((resolve) => setTimeout(resolve, 6000));
    // Remove downloaded .npk packages so repeated checks don't consume flash.
    await routerScript(
      req.params.id,
      '/file remove [find name~"\\.npk$"]',
      `fw-cleanup-${Date.now()}`,
    ).catch(() => {});
    const firmware = await readFirmware(req.params.id);
    res.json({ success: true, ...firmware });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

router.post('/:id/firmware/update', requireRole(ROLES.ADMIN), async (req, res) => {
  try {
    // Installs the latest version from the configured channel and reboots.
    const result = await routerScript(
      req.params.id,
      '/system package update install',
      `fw-update-${Date.now()}`,
    );
    res.json({
      success: true,
      rebooting: true,
      message: 'Firmware update started. The router will reboot and reconnect shortly.',
      result,
    });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

router.post('/:id/firmware/downgrade', requireRole(ROLES.ADMIN), async (req, res) => {
  try {
    const version = String(req.body?.version || '').trim();
    if (!/^\d+\.\d+(\.\d+)?$/.test(version)) {
      return res.status(400).json({ error: 'Enter a valid version, e.g. 7.24.2' });
    }
    const firmware = await readFirmware(req.params.id);
    const arch = String(firmware.resource?.['architecture-name'] || 'mipsbe').toLowerCase();
    const freeSpace = Number(firmware.resource?.['free-hdd-space'] || 0);
    if (freeSpace && freeSpace < 12500000) {
      return res.status(400).json({
        error: `Not enough free space on the router (${Math.round(freeSpace / 1048576)} MB). A RouterOS package needs about 11 MB. Free space by removing old files/packages first.`,
      });
    }
    const packageName = `routeros-${arch}-${version}.npk`;
    const url = `https://download.mikrotik.com/routeros/${version}/${packageName}`;
    const script = [
      `/tool fetch mode=https url="${url}" dst-path="${packageName}"`,
      '/system package downgrade',
    ].join('\n');
    const result = await routerScript(req.params.id, script, `fw-downgrade-${Date.now()}`);
    res.json({
      success: true,
      rebooting: true,
      version,
      message: `Downgrade to ${version} started. The router will reboot.`,
      result,
    });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

router.post('/:id/firmware/routerboot-upgrade', requireRole(ROLES.ADMIN), async (req, res) => {
  try {
    const result = await routerScript(
      req.params.id,
      '/system routerboard upgrade',
      `fw-routerboot-${Date.now()}`,
    );
    res.json({
      success: true,
      rebooting: true,
      message: 'RouterBOOT firmware upgrade started. Reboot the router to apply it.',
      result,
    });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

module.exports = router;
