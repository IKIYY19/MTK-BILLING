const express = require("express");
const aiService = require("../services/aiService");
const logger = require("../utils/logger");

const router = express.Router();

router.get("/status", async (req, res) => {
  const cfg = await aiService.config();
  res.json({
    configured: await aiService.isConfigured(),
    provider: cfg.provider,
    model: cfg.model,
    source: cfg.source,
    allow_writes: cfg.allowWrites,
  });
});

router.post("/models", async (req, res) => {
  try {
    const { provider, base_url, api_key, timeout_ms } = req.body || {};
    const result = await aiService.listModels({ provider, base_url, api_key, timeout_ms });
    res.json(result);
  } catch (error) {
    logger.warn("AI model discovery failed", { error: error.message });
    res.status(400).json({ error: error.message });
  }
});

router.post("/chat", async (req, res) => {
  try {
    if (!(await aiService.isConfigured())) {
      return res.status(400).json({
        error: "AI is not configured. Add your credentials under Integrations → AI Assistant.",
        configured: false,
      });
    }
    const { message, history, stream } = req.body || {};
    if (stream) {
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders?.();
      const result = await aiService.chat({
        message,
        history,
        userId: req.user?.id || null,
        stream: true,
        onToken: (token) => res.write(`data: ${JSON.stringify({ token })}\n\n`),
      });
      res.write(`data: ${JSON.stringify({ done: true, answer: result.answer, tools_used: result.tools_used })}\n\n`);
      return res.end();
    }
    const result = await aiService.chat({
      message,
      history,
      userId: req.user?.id || null,
    });
    res.json({ ...result, configured: true });
  } catch (error) {
    logger.error("AI chat request failed", {
      userId: req.user?.id || null,
      error: error.message,
    });
    if (res.headersSent) {
      res.write(`data: ${JSON.stringify({ done: true, error: error.message })}\n\n`);
      return res.end();
    }
    const status = error.code === "AI_INVALID_MESSAGE" ? 400 : 502;
    res.status(status).json({ error: error.message, configured: await aiService.isConfigured() });
  }
});

module.exports = router;
