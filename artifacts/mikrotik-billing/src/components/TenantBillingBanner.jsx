import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import axios from "axios";
import { AlertTriangle } from "lucide-react";
import { getToken, getUser } from "../lib/auth";

const API = import.meta.env.VITE_API_URL || "/api";

export function TenantBillingBanner() {
  const [status, setStatus] = useState(null);
  const user = getUser();

  useEffect(() => {
    if (!user?.tenant_id || !getToken()) {
      return;
    }
    let alive = true;
    axios
      .get(`${API}/tenant-billing/status`, {
        headers: { Authorization: `Bearer ${getToken()}` },
      })
      .then(({ data }) => {
        if (alive) {
          setStatus(data);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [user?.tenant_id]);

  if (
    !status ||
    (!status.is_read_only && !status.needs_upgrade && status.status !== "trial")
  ) {
    return null;
  }

  const urgent = status.is_read_only || status.needs_upgrade;
  const text =
    status.status === "suspended"
      ? "Your account is read-only until you pay your platform subscription."
      : status.status === "grace"
        ? `Grace period ends ${new Date(status.grace_ends_at).toLocaleDateString()}. Pay to keep full access.`
        : status.needs_upgrade
          ? `${status.upgrade_reason}. Upgrade to Pro to add more clients.`
          : `Your ${status.days_left}-day trial is active. Set up billing before it ends.`;

  return (
    <div
      className={`flex items-center justify-center gap-3 px-4 py-2 text-sm ${
        urgent
          ? "bg-red-500/15 text-red-300 border-b border-red-500/30"
          : "bg-blue-500/10 text-blue-300 border-b border-blue-500/20"
      }`}
    >
      <AlertTriangle className="w-4 h-4 shrink-0" />
      <span>{text}</span>
      <Link to="/tenant-billing" className="font-semibold underline shrink-0">
        {urgent ? "Pay now" : "Plan & Billing"}
      </Link>
    </div>
  );
}
