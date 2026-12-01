/**
 * Storage Routes
 * Handles file storage operations via Google Cloud Storage
 */

const express = require('express');
const multer = require('multer');
const GoogleCloudStorageService = require('../services/googleCloudStorage');
const { decryptObject } = require('../utils/encryption');
const { requireRole, ROLES } = require('../middleware/auth');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

router.use(requireRole(ROLES.ADMIN));

function tenantPrefix(req) {
  const tenantId = req.user?.tenant_id || '00000000-0000-0000-0000-000000000001';
  return `tenants/${tenantId}/`;
}

function safeName(value) {
  if (typeof value !== 'string') {return null;}
  const name = value.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!name || name.length > 255 || !/^[A-Za-z0-9._/-]+$/.test(name)) {return null;}
  if (name.split('/').some((part) => !part || part === '.' || part === '..')) {return null;}
  return name;
}

function scopedKey(req, value) {
  const name = safeName(value);
  if (!name) {return null;}
  const prefix = tenantPrefix(req);
  return name.startsWith(prefix) ? name : `${prefix}${name}`;
}

async function getIntegrationConfig(serviceName) {
  try {
    if (!global.db) {return null;}
    const result = await global.db.query(
      'SELECT config_data, is_active FROM integrations WHERE service_name = $1 AND is_active = true LIMIT 1',
      [serviceName]
    );
    if (result.rows.length === 0) {return null;}
    return decryptObject(result.rows[0].config_data);
  } catch (error) {
    console.error('Error fetching integration config:', error);
    return null;
  }
}

async function getGcsService() {
  const integrationConfig = await getIntegrationConfig('google_cloud_storage');
  if (integrationConfig) {
    return new GoogleCloudStorageService({
      projectId: integrationConfig.project_id,
      keyFilename: integrationConfig.key_filename,
      bucketName: integrationConfig.bucket_name,
    });
  }
  return new GoogleCloudStorageService();
}

router.post('/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {return res.status(400).json({ error: 'file is required' });}
    const key = scopedKey(req, req.body.destination || req.file.originalname);
    if (!key) {return res.status(400).json({ error: 'Invalid destination' });}

    const gcs = await getGcsService();
    const result = await gcs.uploadBuffer(req.file.buffer, key, {
      ...(req.body.metadata || {}),
      contentType: req.file.mimetype,
    });
    res.json(result);
  } catch (e) {
    console.error('Upload file error:', e);
    res.status(500).json({ error: e.message });
  }
});

router.post('/upload-buffer', async (req, res) => {
  try {
    const { buffer, destination, metadata } = req.body || {};
    const key = scopedKey(req, destination);
    if (!buffer || !key) {
      return res.status(400).json({ error: 'buffer and a valid destination are required' });
    }

    const gcs = await getGcsService();
    const result = await gcs.uploadBuffer(Buffer.from(buffer, 'base64'), key, metadata || {});
    res.json(result);
  } catch (e) {
    console.error('Upload buffer error:', e);
    res.status(500).json({ error: e.message });
  }
});

router.get('/download/:filename', async (req, res) => {
  try {
    const key = scopedKey(req, req.params.filename);
    if (!key) {return res.status(400).json({ error: 'Invalid filename' });}

    const gcs = await getGcsService();
    const result = await gcs.downloadFileAsBuffer(key);
    if (!result.success) {return res.status(404).json(result);}
    res.json({ success: true, filename: key, buffer: result.buffer.toString('base64') });
  } catch (e) {
    console.error('Download file error:', e);
    res.status(500).json({ error: e.message });
  }
});

router.delete('/:filename', async (req, res) => {
  try {
    const key = scopedKey(req, req.params.filename);
    if (!key) {return res.status(400).json({ error: 'Invalid filename' });}

    const gcs = await getGcsService();
    const result = await gcs.deleteFile(key);
    res.json(result);
  } catch (e) {
    console.error('Delete file error:', e);
    res.status(500).json({ error: e.message });
  }
});

router.get('/list', async (req, res) => {
  try {
    const suffix = safeName(req.query.prefix || '') || '';
    const prefix = `${tenantPrefix(req)}${suffix}`;
    const requested = parseInt(req.query.maxResults, 10);
    const maxResults = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), 1000) : 100;

    const gcs = await getGcsService();
    const result = await gcs.listFiles(prefix, maxResults);
    res.json(result);
  } catch (e) {
    console.error('List files error:', e);
    res.status(500).json({ error: e.message });
  }
});

router.get('/metadata/:filename', async (req, res) => {
  try {
    const key = scopedKey(req, req.params.filename);
    if (!key) {return res.status(400).json({ error: 'Invalid filename' });}

    const gcs = await getGcsService();
    const result = await gcs.getFileMetadata(key);
    res.json(result);
  } catch (e) {
    console.error('Get metadata error:', e);
    res.status(500).json({ error: e.message });
  }
});

router.post('/signed-url', async (req, res) => {
  try {
    const key = scopedKey(req, req.body?.filename);
    if (!key) {return res.status(400).json({ error: 'A valid filename is required' });}
    const requested = parseInt(req.body.expiresIn, 10);
    const expiresIn = Number.isFinite(requested) ? Math.min(Math.max(requested, 60), 86400) : 3600;

    const gcs = await getGcsService();
    const result = await gcs.generateSignedUrl(key, expiresIn);
    res.json(result);
  } catch (e) {
    console.error('Generate signed URL error:', e);
    res.status(500).json({ error: e.message });
  }
});

router.post('/copy', async (req, res) => {
  try {
    const source = scopedKey(req, req.body?.source);
    const destination = scopedKey(req, req.body?.destination);
    if (!source || !destination) {
      return res.status(400).json({ error: 'Valid source and destination are required' });
    }

    const gcs = await getGcsService();
    const result = await gcs.copyFile(source, destination);
    res.json(result);
  } catch (e) {
    console.error('Copy file error:', e);
    res.status(500).json({ error: e.message });
  }
});

router.get('/backups', async (req, res) => {
  try {
    const gcs = await getGcsService();
    const result = await gcs.listBackups();
    res.json(result);
  } catch (e) {
    console.error('List backups error:', e);
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
