import React, { useEffect, useMemo, useState } from "react";
import axios from "axios";
import {
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Plus,
  X,
  Receipt,
  CreditCard,
  AlertTriangle,
  Sparkles,
  Clock,
  Pencil,
  Trash2,
  Globe,
} from "lucide-react";
import { getToken } from "../lib/auth";
import { useToast } from "../hooks/useToast";
import { PageHeader } from "../components/PageHeader";

const API = import.meta.env.VITE_API_URL || "/api";
const authHeaders = () => ({ Authorization: `Bearer ${getToken()}` });

const TYPES = [
  { key: "custom", label: "My events", color: "#3b82f6" },
  { key: "invoice", label: "Invoice due", color: "#f59e0b" },
  { key: "expiry", label: "Expiries", color: "#ef4444" },
  { key: "payment", label: "Payments", color: "#10b981" },
  { key: "platform", label: "Platform", color: "#8b5cf6" },
  { key: "holiday", label: "Holidays", color: "#14b8a6" },
];

const COLORS = ["#3b82f6", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#0ea5e9"];

function dayKey(date) {
  const text = String(date || "");
  // Date-only values (holidays, due dates) must not shift with the timezone.
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    return text;
  }
  const d = new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function monthRange(current) {
  const from = new Date(current.getFullYear(), current.getMonth(), 1);
  const to = new Date(current.getFullYear(), current.getMonth() + 1, 1);
  return { from, to };
}

function eventIcon(type) {
  if (type === "invoice") return Receipt;
  if (type === "payment") return CreditCard;
  if (type === "expiry") return AlertTriangle;
  if (type === "platform") return Sparkles;
  if (type === "holiday") return Globe;
  return Clock;
}

const emptyForm = (date) => ({
  title: "",
  description: "",
  date,
  time: "09:00",
  allDay: false,
  color: "#3b82f6",
  reminderMinutes: 15,
});

export function CalendarPage() {
  const toast = useToast();
  const [current, setCurrent] = useState(
    () => new Date(new Date().getFullYear(), new Date().getMonth(), 1),
  );
  const [events, setEvents] = useState([]);
  const [holidays, setHolidays] = useState([]);
  const [countries, setCountries] = useState([]);
  const [holidayCountries, setHolidayCountries] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("calendar_countries") || "null");
      return Array.isArray(saved) && saved.length ? saved : ["KE", "US", "GB"];
    } catch {
      return ["KE", "US", "GB"];
    }
  });
  const [showCountries, setShowCountries] = useState(false);
  const [selected, setSelected] = useState(dayKey(new Date()));
  const [hidden, setHidden] = useState([]);
  const [loading, setLoading] = useState(false);
  const [modal, setModal] = useState(null);
  const [form, setForm] = useState(emptyForm(dayKey(new Date())));
  const [saving, setSaving] = useState(false);

  const load = async () => {
    const { from, to } = monthRange(current);
    setLoading(true);
    try {
      const { data } = await axios.get(`${API}/calendar/events`, {
        headers: authHeaders(),
        params: { from: from.toISOString(), to: to.toISOString() },
      });
      setEvents(data.events || []);
    } catch (e) {
      toast.error(e.response?.data?.error || "Could not load calendar");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);

  useEffect(() => {
    axios
      .get(`${API}/calendar/countries`, { headers: authHeaders() })
      .then(({ data }) => setCountries(Array.isArray(data) ? data : []))
      .catch(() => {});
  }, []);

  useEffect(() => {
    localStorage.setItem("calendar_countries", JSON.stringify(holidayCountries));
    axios
      .get(`${API}/calendar/holidays`, {
        headers: authHeaders(),
        params: {
          year: current.getFullYear(),
          countries: holidayCountries.join(","),
        },
      })
      .then(({ data }) => setHolidays(data.events || []))
      .catch(() => setHolidays([]));
  }, [current, holidayCountries]);

  const visibleEvents = useMemo(
    () => [...events, ...holidays].filter((event) => !hidden.includes(event.eventType)),
    [events, holidays, hidden],
  );

  const byDay = useMemo(() => {
    const map = {};
    for (const event of visibleEvents) {
      const key = dayKey(event.start);
      if (!map[key]) {
        map[key] = [];
      }
      map[key].push(event);
    }
    for (const key of Object.keys(map)) {
      map[key].sort((a, b) => new Date(a.start) - new Date(b.start));
    }
    return map;
  }, [visibleEvents]);

  const days = useMemo(() => {
    const { from } = monthRange(current);
    const start = new Date(from);
    start.setDate(1 - ((start.getDay() + 6) % 7));
    return Array.from({ length: 42 }, (_, index) => {
      const day = new Date(start);
      day.setDate(start.getDate() + index);
      return day;
    });
  }, [current]);

  const selectedEvents = byDay[selected] || [];
  const todayKey = dayKey(new Date());

  const toggleCountry = (code) => {
    setHolidayCountries((prev) =>
      prev.includes(code) ? prev.filter((item) => item !== code) : [...prev, code],
    );
  };

  const openCreate = (date = selected) => {
    setForm(emptyForm(date));
    setModal({ mode: "create" });
  };

  const openEdit = (event) => {
    const start = new Date(event.start);
    setForm({
      title: event.title,
      description: event.description || "",
      date: dayKey(start),
      time: `${String(start.getHours()).padStart(2, "0")}:${String(start.getMinutes()).padStart(2, "0")}`,
      allDay: !!event.allDay,
      color: event.color || "#3b82f6",
      reminderMinutes: Number(event.reminderMinutes || 0),
    });
    setModal({ mode: "edit", id: event.referenceId });
  };

  const saveEvent = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const start = form.allDay
        ? new Date(`${form.date}T00:00:00`)
        : new Date(`${form.date}T${form.time || "09:00"}:00`);
      const payload = {
        title: form.title,
        description: form.description,
        start: start.toISOString(),
        allDay: form.allDay,
        color: form.color,
        reminderMinutes: Number(form.reminderMinutes || 0),
      };
      if (modal.mode === "edit") {
        await axios.put(`${API}/calendar/events/${modal.id}`, payload, {
          headers: authHeaders(),
        });
      } else {
        await axios.post(`${API}/calendar/events`, payload, {
          headers: authHeaders(),
        });
      }
      toast.success(modal.mode === "edit" ? "Event updated" : "Event added");
      setModal(null);
      await load();
    } catch (err) {
      toast.error(err.response?.data?.error || "Could not save event");
    } finally {
      setSaving(false);
    }
  };

  const deleteEvent = async (id) => {
    try {
      await axios.delete(`${API}/calendar/events/${id}`, { headers: authHeaders() });
      toast.success("Event deleted");
      setModal(null);
      await load();
    } catch (err) {
      toast.error(err.response?.data?.error || "Could not delete event");
    }
  };

  return (
    <div className="ui-page h-full overflow-y-auto">
      <PageHeader
        icon={CalendarDays}
        title="Calendar"
        subtitle="Invoice due dates, expiries, payments and your own events"
        actions={
          <>
            <button
              onClick={() => setCurrent(new Date(new Date().getFullYear(), new Date().getMonth(), 1))}
              className="ui-btn ui-btn-ghost"
            >
              Today
            </button>
            <button
              onClick={() => setCurrent(new Date(current.getFullYear(), current.getMonth() - 1, 1))}
              className="ui-btn ui-btn-ghost !px-3"
              aria-label="Previous month"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <span className="min-w-[160px] text-center font-semibold" style={{ color: "var(--text-primary)" }}>
              {current.toLocaleDateString("en-KE", { month: "long", year: "numeric" })}
            </span>
            <button
              onClick={() => setCurrent(new Date(current.getFullYear(), current.getMonth() + 1, 1))}
              className="ui-btn ui-btn-ghost !px-3"
              aria-label="Next month"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
            <div className="relative">
              <button
                onClick={() => setShowCountries((open) => !open)}
                className="ui-btn ui-btn-ghost"
                title="Choose countries for public holidays"
              >
                <Globe className="w-4 h-4" /> Holidays ({holidayCountries.length})
              </button>
              {showCountries && (
                <div
                  className="absolute right-0 top-full z-50 mt-2 w-72 rounded-xl p-3 shadow-xl"
                  style={{ background: "var(--bg-card)", border: "1px solid var(--border-medium)" }}
                >
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs font-bold uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>
                      Public holidays
                    </span>
                    <button
                      onClick={() => setShowCountries(false)}
                      className="text-zinc-400 hover:text-white"
                      aria-label="Close"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                  <div className="max-h-64 overflow-y-auto space-y-0.5">
                    {countries.map((country) => (
                      <button
                        key={country.code}
                        onClick={() => toggleCountry(country.code)}
                        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-zinc-500/10"
                        style={{ color: "var(--text-primary)" }}
                      >
                        <span
                          className={`flex h-4 w-4 items-center justify-center rounded border text-[10px] ${
                            holidayCountries.includes(country.code)
                              ? "border-blue-500 bg-blue-500 text-white"
                              : "border-zinc-500"
                          }`}
                        >
                          {holidayCountries.includes(country.code) ? "✓" : ""}
                        </span>
                        <span className="font-mono text-xs opacity-70">{country.code}</span>
                        {country.name}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <button onClick={() => openCreate()} className="ui-btn ui-btn-primary">
              <Plus className="w-4 h-4" /> Add event
            </button>
          </>
        }
      />

      <div className="flex flex-wrap gap-2 mb-5">
        {TYPES.map((type) => (
          <button
            key={type.key}
            onClick={() =>
              setHidden((prev) =>
                prev.includes(type.key)
                  ? prev.filter((item) => item !== type.key)
                  : [...prev, type.key],
              )
            }
            className={`flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs transition-colors ${
              hidden.includes(type.key)
                ? "border-zinc-800 text-zinc-600 line-through"
                : "border-zinc-700 text-zinc-300 hover:bg-zinc-800"
            }`}
          >
            <span className="w-2.5 h-2.5 rounded-full" style={{ background: type.color }} />
            {type.label}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-[1fr_320px] gap-5">
        <div className="ui-card overflow-hidden">
          <div className="grid grid-cols-7 border-b border-zinc-800">
            {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((label) => (
              <div key={label} className="px-3 py-2 text-center text-xs font-semibold uppercase tracking-wider text-zinc-500">
                {label}
              </div>
            ))}
          </div>
          <div className="grid grid-cols-7">
            {days.map((day) => {
              const key = dayKey(day);
              const inMonth = day.getMonth() === current.getMonth();
              const dayEvents = byDay[key] || [];
              return (
                <button
                  key={key}
                  onClick={() => setSelected(key)}
                  className={`min-h-[110px] border-b border-r border-zinc-800/70 p-2 text-left transition-colors ${
                    inMonth ? "bg-zinc-900/20" : "bg-zinc-950/40"
                  } ${selected === key ? "ring-2 ring-inset ring-blue-500/60" : "hover:bg-zinc-800/40"}`}
                >
                  <div className="flex items-center justify-between mb-1">
                    <span
                      className={`text-sm font-semibold ${
                        key === todayKey
                          ? "flex items-center justify-center w-6 h-6 rounded-full bg-blue-600 text-white"
                          : inMonth
                            ? "text-zinc-300"
                            : "text-zinc-600"
                      }`}
                    >
                      {day.getDate()}
                    </span>
                    {dayEvents.length > 0 && (
                      <span className="text-[10px] text-zinc-500">{dayEvents.length}</span>
                    )}
                  </div>
                  <div className="space-y-1">
                    {dayEvents.slice(0, 2).map((event) => (
                      <div
                        key={event.id}
                        className="truncate rounded px-1.5 py-0.5 text-[11px]"
                        style={{
                          background: `${event.color}22`,
                          color: event.color,
                          borderLeft: `2px solid ${event.color}`,
                        }}
                        title={event.title}
                      >
                        {event.title}
                      </div>
                    ))}
                    {dayEvents.length > 2 && (
                      <div className="text-[10px] text-zinc-500">+{dayEvents.length - 2} more</div>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div className="ui-card p-5">
          <div className="flex items-center justify-between mb-4">
            <h2 className="font-semibold text-white">
              {new Date(`${selected}T12:00:00`).toLocaleDateString("en-KE", {
                weekday: "long",
                day: "numeric",
                month: "long",
              })}
            </h2>
            <button
              onClick={() => openCreate(selected)}
              className="rounded-lg border border-zinc-700 p-1.5 text-zinc-300 hover:bg-zinc-800"
              title="Add event on this day"
            >
              <Plus className="w-4 h-4" />
            </button>
          </div>

          {selectedEvents.length === 0 ? (
            <p className="text-sm text-zinc-500">Nothing scheduled for this day.</p>
          ) : (
            <div className="space-y-3">
              {selectedEvents.map((event) => {
                const Icon = eventIcon(event.eventType);
                return (
                  <div
                    key={event.id}
                    className="rounded-xl border border-zinc-800 bg-zinc-950/40 p-3"
                  >
                    <div className="flex items-start gap-2">
                      <span
                        className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
                        style={{ background: `${event.color}22`, color: event.color }}
                      >
                        <Icon className="w-4 h-4" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-white">{event.title}</p>
                        <p className="text-xs text-zinc-500">{event.description}</p>
                        <div className="mt-1 flex items-center gap-2 text-[11px] text-zinc-500">
                          <Clock className="w-3 h-3" />
                          {event.allDay
                            ? "All day"
                            : new Date(event.start).toLocaleTimeString("en-KE", {
                                hour: "2-digit",
                                minute: "2-digit",
                              })}
                          <span className="capitalize">· {event.eventType}</span>
                        </div>
                      </div>
                      {event.editable && (
                        <button
                          onClick={() => openEdit(event)}
                          className="text-zinc-500 hover:text-blue-400"
                          title="Edit"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {modal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <form
            onSubmit={saveEvent}
            className="w-full max-w-lg rounded-2xl border border-zinc-700 bg-zinc-900 p-6 shadow-2xl"
          >
            <div className="flex items-center justify-between mb-5">
              <h2 className="text-lg font-semibold text-white">
                {modal.mode === "edit" ? "Edit event" : "New event"}
              </h2>
              <button type="button" onClick={() => setModal(null)} className="text-zinc-400 hover:text-white">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="space-y-4">
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-zinc-400 mb-1">
                  Title
                </label>
                <input
                  autoFocus
                  value={form.title}
                  onChange={(e) => setForm({ ...form, title: e.target.value })}
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-2 text-sm text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                  required
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold uppercase tracking-wider text-zinc-400 mb-1">
                    Date
                  </label>
                  <input
                    type="date"
                    value={form.date}
                    onChange={(e) => setForm({ ...form, date: e.target.value })}
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-2 text-sm text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                    required
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold uppercase tracking-wider text-zinc-400 mb-1">
                    Time
                  </label>
                  <input
                    type="time"
                    value={form.time}
                    disabled={form.allDay}
                    onChange={(e) => setForm({ ...form, time: e.target.value })}
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-2 text-sm text-white disabled:opacity-40 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>
              </div>
              <label className="flex items-center gap-2 text-sm text-zinc-300">
                <input
                  type="checkbox"
                  checked={form.allDay}
                  onChange={(e) => setForm({ ...form, allDay: e.target.checked })}
                  className="h-4 w-4 rounded border-zinc-600 bg-zinc-800"
                />
                All-day event
              </label>
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-zinc-400 mb-1">
                  Description
                </label>
                <textarea
                  rows={3}
                  value={form.description}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-2 text-sm text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-zinc-400 mb-1">
                  Color
                </label>
                <div className="flex gap-2">
                  {COLORS.map((color) => (
                    <button
                      key={color}
                      type="button"
                      onClick={() => setForm({ ...form, color })}
                      className={`h-7 w-7 rounded-full border-2 ${
                        form.color === color ? "border-white" : "border-transparent"
                      }`}
                      style={{ background: color }}
                      aria-label={`Color ${color}`}
                    />
                  ))}
                </div>
              </div>
            </div>
            <div className="mt-6 flex justify-end gap-3">
              {modal.mode === "edit" && (
                <button
                  type="button"
                  onClick={() => deleteEvent(modal.id)}
                  className="mr-auto flex items-center gap-2 rounded-lg border border-red-500/30 px-3 py-2 text-sm text-red-400 hover:bg-red-500/10"
                >
                  <Trash2 className="w-4 h-4" /> Delete
                </button>
              )}
              <button
                type="button"
                onClick={() => setModal(null)}
                className="rounded-lg border border-zinc-700 px-4 py-2 text-sm text-zinc-300 hover:bg-zinc-800"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-500 disabled:opacity-60"
              >
                {saving ? "Saving…" : modal.mode === "edit" ? "Save changes" : "Add event"}
              </button>
            </div>
          </form>
        </div>
      )}
      {loading && (
        <div className="fixed bottom-5 right-5 rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-300">
          Loading calendar…
        </div>
      )}
    </div>
  );
}
