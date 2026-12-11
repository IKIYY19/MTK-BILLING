/**
 * Billing calendar: tenant-scoped personal events plus automatically derived
 * billing events (invoice due dates, subscription expiries, payments, trial).
 */

const express = require("express");
const axios = require("axios");
const { v4: uuidv4 } = require("uuid");
const { getDb } = require("../db");
const { authenticate } = require("../middleware/auth");

const router = express.Router();
router.use(authenticate);

function dateRange(req) {
  const now = new Date();
  const from = req.query.from ? new Date(req.query.from) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const to = req.query.to
    ? new Date(req.query.to)
    : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return {
    from: Number.isNaN(from.getTime()) ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)) : from,
    to: Number.isNaN(to.getTime()) ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)) : to,
  };
}

function scope(req, column, params, startIndex = 1) {
  if (!req.tenantId) {
    return { clause: "", params };
  }
  params.push(req.tenantId);
  return { clause: ` AND ${column} = $${params.length}`, params };
}

function customEvent(row) {
  return {
    id: row.id,
    title: row.title,
    description: row.description || "",
    start: row.start_at,
    end: row.end_at || null,
    allDay: !!row.all_day,
    eventType: row.event_type || "custom",
    color: row.color || "#3b82f6",
    reminderMinutes: Number(row.reminder_minutes || 0),
    source: "custom",
    editable: true,
    referenceId: row.id,
  };
}

// Public holidays from Nager.Date (free, no key). Cached for 24 hours so the
// calendar never blocks on an external call during normal page loads.
const HOLIDAY_CACHE_MS = 24 * 60 * 60 * 1000;
const holidayCache = new Map();
const HOLIDAY_COUNTRIES = {
  KE: "Kenya", US: "United States", GB: "United Kingdom", DE: "Germany",
  FR: "France", IN: "India", NG: "Nigeria", ZA: "South Africa",
  AU: "Australia", CA: "Canada", JP: "Japan", BR: "Brazil", AE: "UAE",
  SA: "Saudi Arabia", SG: "Singapore", IT: "Italy", ES: "Spain", NL: "Netherlands",
  NZ: "New Zealand", MX: "Mexico", EG: "Egypt", GH: "Ghana", TZ: "Tanzania",
  UG: "Uganda", ET: "Ethiopia", MA: "Morocco",
};

async function fetchHolidays(year, country) {
  const key = `${year}:${country}`;
  const cached = holidayCache.get(key);
  if (cached && Date.now() - cached.at < HOLIDAY_CACHE_MS) {
    return cached.data;
  }
  try {
    const { data } = await axios.get(
      `https://date.nager.at/api/v3/PublicHolidays/${year}/${country}`,
      { timeout: 8000 },
    );
    const events = (Array.isArray(data) ? data : [])
      .filter((holiday) => holiday.global !== false)
      .map((holiday) => ({
        id: `holiday:${country}:${holiday.date}:${holiday.name}`,
        title: holiday.localName || holiday.name,
        description: `${holiday.name} · ${HOLIDAY_COUNTRIES[country] || country}`,
        start: holiday.date,
        end: null,
        allDay: true,
        eventType: "holiday",
        country,
        countryName: HOLIDAY_COUNTRIES[country] || country,
        color: "#14b8a6",
        source: "holiday",
        editable: false,
        referenceId: holiday.date,
      }));
    holidayCache.set(key, { at: Date.now(), data: events });
    return events;
  } catch {
    holidayCache.set(key, { at: Date.now(), data: [] });
    return [];
  }
}

router.get("/holidays", async (req, res) => {
  try {
    const year = Number(req.query.year) || new Date().getFullYear();
    const requested = String(req.query.countries || "KE,US,GB")
      .split(",")
      .map((code) => code.trim().toUpperCase())
      .filter((code) => HOLIDAY_COUNTRIES[code])
      .slice(0, 20);
    const results = await Promise.all(
      requested.map((country) => fetchHolidays(year, country)),
    );
    res.set("Cache-Control", "no-store");
    res.json({ year, countries: requested, events: results.flat() });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get("/countries", (_req, res) => {
  res.json(
    Object.entries(HOLIDAY_COUNTRIES).map(([code, name]) => ({ code, name })),
  );
});

router.get("/events", async (req, res) => {
  try {
    const db = getDb();
    const { from, to } = dateRange(req);
    const events = [];

    const customParams = [from, to];
    const customScope = scope(req, "tenant_id", customParams);
    const custom = await db.query(
      `SELECT * FROM calendar_events
       WHERE start_at >= $1 AND start_at < $2${customScope.clause}
       ORDER BY start_at ASC LIMIT 500`,
      customScope.params,
    );
    events.push(...custom.rows.map(customEvent));

    // Invoice due dates
    const invParams = [from, to];
    const invScope = scope(req, "c.tenant_id", invParams);
    const invoices = await db.query(
      `SELECT i.id, i.invoice_number, i.total, i.due_date, c.name AS customer_name
       FROM invoices i JOIN customers c ON c.id = i.customer_id
       WHERE i.due_date >= $1 AND i.due_date < $2
         AND i.status NOT IN ('paid', 'cancelled', 'void')${invScope.clause}
       ORDER BY i.due_date ASC LIMIT 500`,
      invScope.params,
    );
    events.push(
      ...invoices.rows.map((row) => ({
        id: `invoice:${row.id}`,
        title: `Invoice ${row.invoice_number} due`,
        description: `${row.customer_name || "Customer"} · Ksh ${Number(row.total || 0).toLocaleString()}`,
        start: row.due_date,
        end: null,
        allDay: true,
        eventType: "invoice",
        color: "#f59e0b",
        source: "billing",
        editable: false,
        referenceId: row.id,
      })),
    );

    // Subscription expiries
    const subParams = [from, to];
    const subScope = scope(req, "c.tenant_id", subParams);
    const subscriptions = await db.query(
      `SELECT s.id, s.end_date, c.name AS customer_name, p.name AS plan_name
       FROM subscriptions s
       JOIN customers c ON c.id = s.customer_id
       LEFT JOIN service_plans p ON p.id = s.plan_id
       WHERE s.end_date >= $1 AND s.end_date < $2
         AND s.status NOT IN ('cancelled', 'expired')${subScope.clause}
       ORDER BY s.end_date ASC LIMIT 500`,
      subScope.params,
    );
    events.push(
      ...subscriptions.rows.map((row) => ({
        id: `subscription:${row.id}`,
        title: `${row.plan_name || "Subscription"} expires`,
        description: row.customer_name || "Customer",
        start: row.end_date,
        end: null,
        allDay: true,
        eventType: "expiry",
        color: "#ef4444",
        source: "billing",
        editable: false,
        referenceId: row.id,
      })),
    );

    // Payments received
    const payParams = [from, to];
    const payScope = scope(req, "c.tenant_id", payParams);
    const payments = await db.query(
      `SELECT p.id, p.amount, p.received_at, p.reference, c.name AS customer_name
       FROM payments p JOIN customers c ON c.id = p.customer_id
       WHERE p.received_at >= $1 AND p.received_at < $2${payScope.clause}
       ORDER BY p.received_at ASC LIMIT 500`,
      payScope.params,
    );
    events.push(
      ...payments.rows.map((row) => ({
        id: `payment:${row.id}`,
        title: `Payment Ksh ${Number(row.amount || 0).toLocaleString()}`,
        description: `${row.customer_name || "Customer"}${row.reference ? ` · ${row.reference}` : ""}`,
        start: row.received_at,
        end: null,
        allDay: false,
        eventType: "payment",
        color: "#10b981",
        source: "billing",
        editable: false,
        referenceId: row.id,
      })),
    );

    // Platform trial / paid period deadline for this tenant
    if (req.tenantId) {
      const sub = await db.query(
        "SELECT trial_ends_at, grace_ends_at, paid_until FROM tenant_subscriptions WHERE tenant_id = $1",
        [req.tenantId],
      );
      const row = sub.rows[0];
      if (row) {
        const deadlines = [
          ["trial_ends_at", "Trial ends", "#8b5cf6"],
          ["grace_ends_at", "Grace period ends", "#f97316"],
          ["paid_until", "Platform plan renews", "#0ea5e9"],
        ];
        for (const [field, title, color] of deadlines) {
          if (!row[field]) {
            continue;
          }
          const at = new Date(row[field]);
          if (at >= from && at < to) {
            events.push({
              id: `platform:${field}`,
              title,
              description: "Giraffe Billing platform subscription",
              start: at,
              end: null,
              allDay: true,
              eventType: "platform",
              color,
              source: "billing",
              editable: false,
              referenceId: field,
            });
          }
        }
      }
    }

    res.json({ from, to, events });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post("/events", async (req, res) => {
  try {
    const { title, description, start, end, allDay, color, reminderMinutes } = req.body || {};
    if (!title || !String(title).trim()) {
      return res.status(400).json({ error: "A title is required" });
    }
    const startAt = new Date(start);
    if (Number.isNaN(startAt.getTime())) {
      return res.status(400).json({ error: "A valid start date is required" });
    }
    const result = await getDb().query(
      `INSERT INTO calendar_events
        (id, tenant_id, title, description, start_at, end_at, all_day, color, reminder_minutes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [
        uuidv4(),
        req.tenantId || null,
        String(title).trim().slice(0, 255),
        String(description || "").slice(0, 4000),
        startAt,
        end ? new Date(end) : null,
        !!allDay,
        String(color || "#3b82f6").slice(0, 20),
        Math.max(0, Number(reminderMinutes || 0)),
        req.user?.id || null,
      ],
    );
    res.status(201).json(customEvent(result.rows[0]));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put("/events/:id", async (req, res) => {
  try {
    const { title, description, start, end, allDay, color, reminderMinutes } = req.body || {};
    if (!title || !String(title).trim()) {
      return res.status(400).json({ error: "A title is required" });
    }
    const values = [
      String(title).trim().slice(0, 255),
      String(description || "").slice(0, 4000),
      new Date(start),
      end ? new Date(end) : null,
      !!allDay,
      String(color || "#3b82f6").slice(0, 20),
      Math.max(0, Number(reminderMinutes || 0)),
    ];
    const idParam = values.length + 1;
    const tenantParam = req.tenantId ? idParam + 1 : null;
    const tenantClause = tenantParam ? ` AND tenant_id = $${tenantParam}` : "";
    values.push(req.params.id);
    if (tenantParam) {
      values.push(req.tenantId);
    }
    const result = await getDb().query(
      `UPDATE calendar_events SET
         title = $1, description = $2, start_at = $3, end_at = $4,
         all_day = $5, color = $6, reminder_minutes = $7, updated_at = NOW()
       WHERE id = $${idParam}${tenantClause} RETURNING *`,
      values,
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Event not found" });
    }
    res.json(customEvent(result.rows[0]));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.delete("/events/:id", async (req, res) => {
  try {
    const params = [req.params.id];
    const tenantClause = req.tenantId ? ` AND tenant_id = $${params.length + 1}` : "";
    if (req.tenantId) {
      params.push(req.tenantId);
    }
    const result = await getDb().query(
      `DELETE FROM calendar_events WHERE id = $1${tenantClause} RETURNING id`,
      params,
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Event not found" });
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
