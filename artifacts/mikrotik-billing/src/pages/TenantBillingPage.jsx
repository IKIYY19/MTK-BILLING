import React, { useCallback, useEffect, useState } from "react";
import axios from "axios";
import { CreditCard, RefreshCw, CheckCircle2, AlertTriangle, Clock } from "lucide-react";
import { useToast } from "../hooks/useToast";
import { getToken } from "../lib/auth";

const API = import.meta.env.VITE_API_URL || "/api";
const authHeaders = () => ({ Authorization: `Bearer ${getToken()}` });

const money = (value) =>
  `Ksh ${Number(value || 0).toLocaleString("en-KE", { maximumFractionDigits: 2 })}`;

export function TenantBillingPage() {
  const toast = useToast();
  const [status, setStatus] = useState(null);
  const [phone, setPhone] = useState("");
  const [loading, setLoading] = useState(false);
  const [paying, setPaying] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await axios.get(`${API}/tenant-billing/status`, {
        headers: authHeaders(),
      });
      setStatus(data);
    } catch (e) {
      toast.error(e.response?.data?.error || "Could not load billing status");
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    load();
  }, [load]);

  const pay = async (plan) => {
    if (!phone || phone.replace(/\D/g, "").length < 9) {
      toast.error("Enter the M-Pesa phone number that will pay");
      return;
    }
    setPaying(plan);
    setNotice("");
    try {
      const { data } = await axios.post(
        `${API}/tenant-billing/checkout`,
        { plan, phone },
        { headers: authHeaders() },
      );
      setNotice(
        `${data.message} — check your phone for the Ksh ${data.amount} prompt (ref ${data.reference}).`,
      );
      toast.success("STK push sent");
      // Give Daraja a few seconds, then refresh automatically.
      let attempts = 0;
      const timer = setInterval(async () => {
        attempts += 1;
        await load();
        if (attempts >= 8) {
          clearInterval(timer);
        }
      }, 6000);
    } catch (e) {
      toast.error(e.response?.data?.error || "Could not start M-Pesa payment");
    } finally {
      setPaying("");
    }
  };

  const verify = async (paymentId) => {
    try {
      const { data } = await axios.post(
        `${API}/tenant-billing/verify`,
        { payment_id: paymentId },
        { headers: authHeaders() },
      );
      toast.success(data.verified ? "Payment confirmed" : "Not yet confirmed");
      await load();
    } catch (e) {
      toast.error(e.response?.data?.error || "Could not verify payment");
    }
  };

  if (!status) {
    return (
      <div className="p-8 text-zinc-400">
        {loading ? "Loading billing status…" : "No billing information available."}
      </div>
    );
  }

  const tier = status.plan === "pro" ? "Pro" : status.plan === "basic" ? "Basic" : "Trial";
  const badge =
    status.status === "active"
      ? { text: "Active", cls: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30" }
      : status.status === "trial"
        ? { text: `${status.days_left} days of trial left`, cls: "bg-blue-500/15 text-blue-400 border-blue-500/30" }
        : status.status === "grace"
          ? { text: "Grace period", cls: "bg-amber-500/15 text-amber-400 border-amber-500/30" }
          : { text: "Read-only — payment required", cls: "bg-red-500/15 text-red-400 border-red-500/30" };

  return (
    <div className="p-6 lg:p-8 max-w-5xl mx-auto space-y-6 overflow-y-auto h-full">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white">Plan &amp; Billing</h1>
          <p className="text-zinc-400 text-sm mt-1">
            Your platform subscription for Giraffe Billing
          </p>
        </div>
        <button
          onClick={load}
          className="flex items-center gap-2 px-3 py-2 rounded-lg border border-zinc-700 text-zinc-300 hover:bg-zinc-800 text-sm"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} /> Refresh
        </button>
      </div>

      {status.message && (
        <div
          className={`flex items-start gap-3 p-4 rounded-xl border text-sm ${
            status.is_read_only || status.needs_upgrade
              ? "bg-red-500/10 border-red-500/30 text-red-300"
              : "bg-blue-500/10 border-blue-500/30 text-blue-300"
          }`}
        >
          <AlertTriangle className="w-5 h-5 shrink-0" />
          <span>{status.message}</span>
        </div>
      )}

      <div className="grid md:grid-cols-3 gap-4">
        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-5">
          <div className="text-xs uppercase tracking-wider text-zinc-500">Current plan</div>
          <div className="text-3xl font-bold text-white mt-2">{tier}</div>
          <span className={`inline-block mt-3 px-2.5 py-1 rounded-full border text-xs ${badge.cls}`}>
            {badge.text}
          </span>
          <div className="text-xs text-zinc-500 mt-3">
            {status.paid_until
              ? `Paid until ${new Date(status.paid_until).toLocaleDateString()}`
              : `Trial ends ${new Date(status.trial_ends_at).toLocaleDateString()}`}
          </div>
        </div>

        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-5">
          <div className="text-xs uppercase tracking-wider text-zinc-500">Clients</div>
          <div className="text-3xl font-bold text-white mt-2">{status.usage.clients}</div>
          <div className="text-xs text-zinc-500 mt-3">
            Basic limit: {status.limits.clients}
          </div>
          <div className="h-1.5 bg-zinc-800 rounded-full mt-3">
            <div
              className="h-1.5 bg-blue-500 rounded-full"
              style={{
                width: `${Math.min(100, (status.usage.clients / Math.max(1, status.limits.clients)) * 100)}%`,
              }}
            />
          </div>
        </div>

        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-5">
          <div className="text-xs uppercase tracking-wider text-zinc-500">Collected this month</div>
          <div className="text-3xl font-bold text-white mt-2">{money(status.usage.revenue)}</div>
          <div className="text-xs text-zinc-500 mt-3">
            Basic limit: {money(status.limits.revenue)}
          </div>
          <div className="h-1.5 bg-zinc-800 rounded-full mt-3">
            <div
              className="h-1.5 bg-violet-500 rounded-full"
              style={{
                width: `${Math.min(100, (status.usage.revenue / Math.max(1, status.limits.revenue)) * 100)}%`,
              }}
            />
          </div>
        </div>
      </div>

      <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-6">
        <div className="flex items-center gap-2 text-white font-semibold mb-1">
          <CreditCard className="w-5 h-5 text-blue-400" /> Pay with M-Pesa
        </div>
        <p className="text-zinc-400 text-sm mb-5">
          An STK push will be sent to the number below. Each payment activates 30 days.
        </p>
        <input
          type="tel"
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
          placeholder="M-Pesa phone, e.g. 0712345678"
          className="w-full md:w-80 px-4 py-3 bg-zinc-800/50 border border-zinc-700 rounded-xl text-white placeholder-zinc-500 focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm"
        />
        {notice && <p className="text-emerald-400 text-sm mt-3">{notice}</p>}
        <div className="grid md:grid-cols-2 gap-4 mt-5">
          <button
            onClick={() => pay("basic")}
            disabled={!!paying}
            className="rounded-xl border border-zinc-700 hover:border-blue-500 bg-zinc-800/50 p-5 text-left transition-all disabled:opacity-60"
          >
            <div className="flex items-center justify-between">
              <span className="font-semibold text-white">Basic</span>
              <span className="text-xl font-bold text-white">{money(status.prices.basic)}<span className="text-xs text-zinc-500">/mo</span></span>
            </div>
            <p className="text-zinc-400 text-xs mt-2">
              Up to {status.limits.clients} clients and {money(status.limits.revenue)} collected per month
            </p>
            <div className="mt-4 text-sm text-blue-400 font-semibold">
              {paying === "basic" ? "Sending STK push…" : "Pay with M-Pesa →"}
            </div>
          </button>
          <button
            onClick={() => pay("pro")}
            disabled={!!paying}
            className={`rounded-xl p-5 text-left transition-all disabled:opacity-60 ${
              status.needs_upgrade
                ? "border border-blue-500 bg-blue-500/10"
                : "border border-zinc-700 hover:border-violet-500 bg-zinc-800/50"
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="font-semibold text-white">Pro</span>
              <span className="text-xl font-bold text-white">{money(status.prices.pro)}<span className="text-xs text-zinc-500">/mo</span></span>
            </div>
            <p className="text-zinc-400 text-xs mt-2">
              Unlimited clients and unlimited collected revenue
            </p>
            <div className="mt-4 text-sm text-violet-400 font-semibold">
              {paying === "pro" ? "Sending STK push…" : "Pay with M-Pesa →"}
            </div>
          </button>
        </div>
      </div>

      <div className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-6">
        <div className="flex items-center gap-2 text-white font-semibold mb-4">
          <Clock className="w-5 h-5 text-zinc-400" /> Payment history
        </div>
        {status.payments?.length === 0 ? (
          <p className="text-zinc-500 text-sm">No platform payments yet.</p>
        ) : (
          <div className="space-y-2">
            {status.payments?.map((p) => (
              <div
                key={p.id}
                className="flex items-center justify-between gap-3 rounded-lg bg-zinc-800/40 px-4 py-3 text-sm"
              >
                <div className="flex items-center gap-3">
                  {p.status === "paid" ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                  ) : (
                    <Clock className="w-4 h-4 text-amber-400" />
                  )}
                  <div>
                    <div className="text-white capitalize">{p.plan} · {money(p.amount)}</div>
                    <div className="text-zinc-500 text-xs">
                      {p.reference} · {new Date(p.created_at).toLocaleString()}
                      {p.mpesa_receipt ? ` · ${p.mpesa_receipt}` : ""}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <span className={`text-xs capitalize ${p.status === "paid" ? "text-emerald-400" : "text-zinc-400"}`}>
                    {p.status}
                  </span>
                  {p.status !== "paid" && p.checkout_request_id && (
                    <button
                      onClick={() => verify(p.id)}
                      className="text-xs text-blue-400 hover:underline"
                    >
                      Check payment
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
