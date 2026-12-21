import React, { useEffect, useState, useRef } from "react";
import { useNavigate } from "react-router-dom";
import axios from "axios";
import {
  Plus,
  Search,
  ExternalLink,
  UserPlus,
  Trash2,
  Pencil,
  ChevronRight,
  Wifi,
  Zap,
  ArrowUpRight,
  ArrowDownRight,
  Clock,
  RefreshCw,
  X,
  MapPin,
  Smartphone,
  Users,
  KeyRound,
  Download,
  Database,
} from "lucide-react";
import { useToast } from "../../hooks/useToast";
import { PageHeader } from "../../components/PageHeader";
import { MpesaStkModal } from "../../components/MpesaStkModal";
import AirtelStkModal from "../../components/AirtelStkModal";
import MtnStkModal from "../../components/MtnStkModal";
import PaystackModal from "../../components/PaystackModal";
import { Button } from "../../components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "../../components/ui/card";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";

const API = import.meta.env.VITE_API_URL || "/api";
const GMAPS_KEY = import.meta.env.VITE_GOOGLE_MAPS_KEY || "";

/* ─── Online Status Badge ─── */
// Formats a timestamp into a local "HH:MM:SS" clock string.
function formatClock(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

// Live presence badge backed by real RADIUS accounting data (no demo values).
function PresenceBadge({ presence, now }) {
  if (!presence) {
    return <span className="customer-session-offline" title="No accounting data">—</span>;
  }
  if (presence.is_online) {
    const since = presence.session_started_at ? ` since ${formatClock(presence.session_started_at)}` : "";
    return (
      <span className="customer-session-online" title={`Online${since}`}>
        <span className="presence-dot presence-dot-online" aria-hidden="true" />
        Online
      </span>
    );
  }
  const offlineAt = presence.last_offline_at ? formatClock(presence.last_offline_at) : "";
  return (
    <span className="customer-session-offline" title={offlineAt ? `Offline at ${offlineAt}` : "No session recorded"}>
      <span className="presence-dot presence-dot-offline" aria-hidden="true" />
      Offline{offlineAt ? ` · ${offlineAt}` : ""}
    </span>
  );
}

export function BillingCustomers() {
  const navigate = useNavigate();
  const toast = useToast();
  const [customers, setCustomers] = useState([]);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState(null);
  const [search, setSearch] = useState("");
  const [form, setForm] = useState({
    name: "",
    email: "",
    phone: "",
    address: "",
    city: "",
    country: "",
    id_number: "",
    status: "active",
    notes: "",
    account_number: "",
    fup_profile_id: "",
    plan_id: "",
    branch_id: "",
    lat: "",
    lng: "",
  });
  const [loading, setLoading] = useState(true);
  const [connections, setConnections] = useState([]);
  const [selectedConnection, setSelectedConnection] = useState("");
  const [presence, setPresence] = useState({});
  const [presenceNow, setPresenceNow] = useState(Date.now());
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [selectAll, setSelectAll] = useState(false);
  const [bulkPlanId, setBulkPlanId] = useState("");
  const [fupProfiles, setFupProfiles] = useState([]);
  const [servicePlans, setServicePlans] = useState([]);
  const [branches, setBranches] = useState([]);
  const [settings, setSettings] = useState({});
  const [portalUrl, setPortalUrl] = useState(null);
  const [portalCredentials, setPortalCredentials] = useState(null);
  const [showMapPicker, setShowMapPicker] = useState(false);
  const [stkTarget, setStkTarget] = useState(null); // customer object for STK modal
  const [airtelTarget, setAirtelTarget] = useState(null);
  const [mtnTarget, setMtnTarget] = useState(null);
  const [paystackTarget, setPaystackTarget] = useState(null);
  const mapPickerRef = useRef(null);
  const pickerMapRef = useRef(null);
  const pickerMarkerRef = useRef(null);

  // Derive company abbreviation: first letter of each word (e.g. GIRAFFE NETWORKS -> GN)
  const getCompanyAbbreviation = () => {
    const cn = settings?.company_name || "";
    const abbr = settings?.company_abbreviation || "";
    if (abbr)
      {return (
        abbr
          .trim()
          .substring(0, 6)
          .toUpperCase()
          .replace(/[^A-Z0-9]/g, "") || "CUST"
      );}
    if (cn) {
      const words = cn.trim().split(/\s+/);
      const derived = words
        .map((w) => w.charAt(0))
        .join("")
        .toUpperCase()
        .substring(0, 4);
      if (derived) {return derived;}
    }
    return "CUST";
  };

  // Auto-generate account number from company prefix
  const generateAccountNumber = (existingCustomers) => {
    const prefix = getCompanyAbbreviation();
    const nextNum =
      (existingCustomers?.filter((c) => c.account_number?.startsWith(prefix))
        .length || 0) + 1;
    return `${prefix}-${String(nextNum).padStart(5, "0")}`;
  };

  useEffect(() => {
    fetchCustomers();
    fetchConnections();
    fetchFUPProfiles();
    fetchServicePlans();
    fetchSettings();
    axios
      .get(`${API}/features/branches`)
      .then(({ data }) => setBranches(Array.isArray(data) ? data : []))
      .catch(() => setBranches([]));
  }, []);
  // Poll real presence (live RouterOS sessions + RADIUS accounting).
  useEffect(() => {
    let mounted = true;
    const fetchPresence = async () => {
      try {
        const { data } = await axios.get(`${API}/radius/presence`);
        if (mounted) {
          setPresence(data?.presence || {});
          setPresenceNow(Date.now());
        }
      } catch {
        // keep last known state on transient errors
      }
    };
    fetchPresence();
    const interval = setInterval(fetchPresence, 5000);
    return () => { mounted = false; clearInterval(interval); };
  }, []);

  const fetchCustomers = async () => {
    setLoading(true);
    try {
      const { data } = await axios.get(`${API}/billing/customers`);
      setCustomers(data);
    } catch (error) {
      console.error("Failed to fetch customers:", error);
      toast.error(
        "Failed to load customers",
        error.response?.data?.error || error.message,
      );
    }
    setLoading(false);
  };

  const fetchConnections = async () => {
    try {
      const { data } = await axios.get(`${API}/mikrotik`);
      setConnections(data);
    } catch (error) {
      console.error("Failed to fetch connections:", error);
      toast.error(
        "Failed to load connections",
        error.response?.data?.error || error.message,
      );
    }
  };

  const fetchFUPProfiles = async () => {
    try {
      const { data } = await axios
        .get(`${API}/fup`)
        .catch(() => ({ data: [] }));
      setFupProfiles(data);
    } catch (error) {
      console.error("Failed to fetch FUP profiles:", error);
    }
  };

  const fetchServicePlans = async () => {
    try {
      const { data } = await axios.get(`${API}/billing/plans`);
      setServicePlans(Array.isArray(data) ? data : []);
    } catch (e) {
      console.error(e);
    }
  };

  const fetchSettings = async () => {
    try {
      const { data } = await axios
        .get(`${API}/settings`)
        .catch(() => ({ data: {} }));
      setSettings(data.settings || data);
    } catch (error) {
      // Silent
    }
  };

  const geocodeAddress = async () => {
    const query = [form.address, form.city, form.country]
      .filter(Boolean)
      .join(", ");
    if (!query) {
      toast.error("Enter an address or city first");
      return;
    }
    try {
      const { data } = await axios.get(
        `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(query)}&limit=1`,
      );
      if (data && data.length > 0) {
        setForm({ ...form, lat: data[0].lat, lng: data[0].lon });
        toast.success("Coordinates found");
      } else {
        toast.error("Address not found. Try being more specific.");
      }
    } catch (e) {
      toast.error("Geocoding failed");
    }
  };
  const toggleMapPicker = () => setShowMapPicker((prev) => !prev);

  // Load Google Maps API once
  useEffect(() => {
    if (!GMAPS_KEY) {return;}
    if (window.google?.maps) {return;}
    if (document.getElementById("gmaps-script")) {return;}
    const script = document.createElement("script");
    script.id = "gmaps-script";
    script.src =
      "https://maps.googleapis.com/maps/api/js?key=" +
      GMAPS_KEY +
      "&libraries=places";
    script.async = true;
    script.defer = true;
    document.head.appendChild(script);
  }, []);

  // Init Google Map when picker shown
  useEffect(() => {
    if (!showMapPicker || pickerMapRef.current) {return;}
    if (!window.google?.maps) {return;}

    requestAnimationFrame(() => {
      if (!mapPickerRef.current || mapPickerRef.current.offsetHeight === 0)
        {return;}
      const latText = String(form.lat ?? "").trim();
      const lngText = String(form.lng ?? "").trim();
      const hasCoords = latText !== "" && lngText !== "" &&
        Number.isFinite(Number(latText)) && Number.isFinite(Number(lngText));
      const lat = hasCoords ? Number(latText) : 0;
      const lng = hasCoords ? Number(lngText) : 0;
      const map = new window.google.maps.Map(mapPickerRef.current, {
        center: { lat, lng },
        zoom: hasCoords ? 14 : 2,
        mapTypeControl: false,
        streetViewControl: false,
      });
      pickerMapRef.current = map;

      const marker = new window.google.maps.Marker({
        map,
        position: { lat, lng },
        draggable: true,
        visible: !!(form.lat && form.lng),
      });
      pickerMarkerRef.current = marker;

      map.addListener("click", (e) => {
        const pos = e.latLng;
        setForm((prev) => ({
          ...prev,
          lat: pos.lat().toFixed(6),
          lng: pos.lng().toFixed(6),
        }));
        marker.setPosition(pos);
        marker.setVisible(true);
      });

      marker.addListener("dragend", () => {
        const pos = marker.getPosition();
        setForm((prev) => ({
          ...prev,
          lat: pos.lat().toFixed(6),
          lng: pos.lng().toFixed(6),
        }));
      });
    });
  }, [showMapPicker, form.lat, form.lng]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    try {
      const submitData = { ...form };
      // Auto-generate account number if not provided
      if (!submitData.account_number && !editing) {
        submitData.account_number = generateAccountNumber(
          submitData.name,
          customers,
        );
      }
      submitData.lat = form.lat || null;
      submitData.lng = form.lng || null;
      submitData.branch_id = form.branch_id || null;
      if (selectedConnection) {
        submitData.mikrotik_connection_id = selectedConnection;
      }

      if (editing) {
        await axios.put(`${API}/billing/customers/${editing.id}`, submitData);
        toast.success("Customer updated successfully");
      } else {
        const { data } = await axios.post(
          `${API}/billing/customers`,
          submitData,
        );
        toast.success(`Customer created: ${data.account_number || data.name}`);
        // Show portal URL and credentials if returned
        if (data.portal_url) {
          setPortalUrl(data.portal_url);
          setPortalCredentials({
            username: data.portal_username,
            password: data.portal_password,
          });
        }
      }
      setShowForm(false);
      setEditing(null);
      setForm({
        name: "",
        email: "",
        phone: "",
        address: "",
        city: "",
        country: "",
        id_number: "",
        status: "active",
        notes: "",
        account_number: "",
        fup_profile_id: "",
        plan_id: "",
        branch_id: "",
        lat: "",
        lng: "",
      });
      fetchCustomers();
    } catch (error) {
      console.error("Failed to save customer:", error);
      toast.error(
        "Failed to save customer",
        error.response?.data?.error || error.message,
      );
    }
  };

  const handleDelete = async (id) => {
    if (!confirm("Delete this customer?")) {return;}
    try {
      await axios.delete(`${API}/billing/customers/${id}`);
      toast.success("Customer deleted");
      fetchCustomers();
    } catch (error) {
      console.error("Failed to delete customer:", error);
      toast.error(
        "Failed to delete customer",
        error.response?.data?.error || error.message,
      );
    }
  };

  const handleExportCustomers = async () => {
    try {
      const token = localStorage.getItem("token");
      const res = await fetch(`${API}/billing/customers-export`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) { throw new Error("Export failed"); }
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `customers-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      window.URL.revokeObjectURL(url);
      toast.success("Customer data exported");
    } catch (e) {
      toast.error("Export failed", e.message);
    }
  };

  const handleBackupCustomers = async () => {
    try {
      await axios.post(`${API}/billing/customers-backup`);
      toast.success("Customer data backup saved");
    } catch (e) {
      toast.error("Backup failed", e.response?.data?.error || e.message);
    }
  };

  // Generate a fresh portal link, password and PIN for an existing customer.
  const handleGenerateLogin = async (c) => {
    try {
      const [urlRes, pinRes] = await Promise.all([
        axios.post(`${API}/billing/customers/${c.id}/portal-url`),
        axios.post(`${API}/billing/customers/${c.id}/reset-pin`),
      ]);
      setPortalUrl(urlRes.data.portal_url);
      setPortalCredentials({
        username: urlRes.data.portal_username,
        password: urlRes.data.password,
        pin: pinRes.data.pin,
      });
      toast.success(`New login generated for ${c.name}`);
    } catch (error) {
      toast.error(
        "Failed to generate login",
        error.response?.data?.error || error.message,
      );
    }
  };

  const editCustomer = (c) => {
    setEditing(c);
    setForm({
      name: c.name,
      email: c.email || "",
      phone: c.phone || "",
      address: c.address || "",
      city: c.city || "",
      country: c.country || "",
      id_number: c.id_number || "",
      status: c.status,
      notes: c.notes || "",
      account_number: c.account_number || "",
      fup_profile_id: c.fup_profile_id || "",
      plan_id: c.subscription?.plan_id || "",
      branch_id: c.branch_id || "",
      lat: c.lat || "",
      lng: c.lng || "",
    });
    setShowForm(true);
  };

  const toggleSelect = (id) => {
    const next = new Set(selectedIds);
    next.has(id) ? next.delete(id) : next.add(id);
    setSelectedIds(next);
  };

  const handleBulkPlanChange = async () => {
    if (!bulkPlanId || selectedIds.size === 0) return;
    if (!confirm(`Change plan for ${selectedIds.size} customer(s)?`)) return;
    try {
      const { data } = await axios.post(`${API}/resellers/bulk/plan-change`, {
        customer_ids: [...selectedIds],
        plan_id: bulkPlanId,
      });
      const updated = data.results.filter(r => !r.error).length;
      toast.success(`Plan updated for ${updated} customer(s)`);
      setSelectedIds(new Set());
      setSelectAll(false);
      setBulkPlanId("");
      fetchCustomers();
    } catch (e) { toast.error("Bulk plan change failed"); }
  };

  const handleBulkSuspend = async (action) => {
    if (selectedIds.size === 0) return;
    const label = action === "suspend" ? "suspend" : "activate";
    if (!confirm(`${label.charAt(0).toUpperCase() + label.slice(1)} ${selectedIds.size} customer(s)?`)) return;
    try {
      await axios.post(`${API}/resellers/bulk/suspend`, {
        customer_ids: [...selectedIds],
        action,
      });
      toast.success(`${selectedIds.size} customer(s) ${label}d`);
      setSelectedIds(new Set());
      setSelectAll(false);
      fetchCustomers();
    } catch (e) { toast.error(`Bulk ${label} failed`); }
  };

  useEffect(() => {
    if (selectAll) {
      setSelectedIds(new Set(filtered.map(c => c.id)));
    } else if (selectedIds.size > 0) {
      setSelectedIds(new Set());
    }
  }, [selectAll]);

  const filtered = customers.filter(
    (c) =>
      c.name.toLowerCase().includes(search.toLowerCase()) ||
      (c.email && c.email.toLowerCase().includes(search.toLowerCase())) ||
      (c.phone && c.phone.includes(search)),
  );

  return (
    <>
    <div className="customers-page">
      <PageHeader
        icon={Users}
        title={`Customers (${customers.length})`}
        subtitle="Manage customer accounts and contact info"
        actions={
        <div className="flex items-center gap-3">
          {connections.length > 0 && (
            <select
              value={selectedConnection}
              onChange={(e) => {
                setSelectedConnection(e.target.value);
              }}
              className="flex h-10 w-48 rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background"
            >
              <option value="">No Router (Offline)</option>
              {connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          )}
          <Button
            variant="outline"
            onClick={handleBackupCustomers}
            title="Save a customer data backup snapshot"
          >
            <Database className="w-4 h-4 mr-2" /> Backup
          </Button>
          <Button
            variant="outline"
            onClick={handleExportCustomers}
            title="Download all customer data as JSON"
          >
            <Download className="w-4 h-4 mr-2" /> Export
          </Button>
          <Button
            onClick={() => {
              setEditing(null);
              setForm({
                name: "",
                email: "",
                phone: "",
                address: "",
                city: "",
                country: "",
                id_number: "",
                status: "active",
                notes: "",
                account_number: "",
                fup_profile_id: "",
                plan_id: "",
                lat: "",
                lng: "",
              });
              setShowForm(true);
            }}
            className="btn-gradient-primary flex items-center gap-2"
          >
            <UserPlus className="w-5 h-5" /> Add Customer
          </Button>
        </div>
        }
      />

      {/* Bulk Actions */}
      <div className="flex items-center gap-3 mb-4 flex-wrap">
        <Button
          variant="outline"
          size="sm"
          onClick={() => setSelectAll(!selectAll)}
          className="gap-1"
        >
          {selectAll ? "Deselect All" : "Select All"}
        </Button>
        {selectedIds.size > 0 && (
          <>
            <span className="text-sm text-zinc-400">{selectedIds.size} selected</span>
            <select
              value={bulkPlanId}
              onChange={e => setBulkPlanId(e.target.value)}
              className="h-9 rounded-md border border-input bg-background px-3 py-1 text-sm"
            >
              <option value="">Change plan...</option>
              {servicePlans.map(p => (
                <option key={p.id} value={p.id}>{p.name} - {p.price}/mo</option>
              ))}
            </select>
            <Button
              variant="default"
              size="sm"
              disabled={!bulkPlanId}
              onClick={handleBulkPlanChange}
              className="gap-1 bg-blue-600 hover:bg-blue-500"
            >
              <Zap className="w-3.5 h-3.5" /> Apply Plan
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => handleBulkSuspend("suspend")}
              className="gap-1 text-amber-400"
            >
              Suspend Selected
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => handleBulkSuspend("activate")}
              className="gap-1 text-green-400"
            >
              Activate Selected
            </Button>
          </>
        )}
      </div>

      {/* Search */}
      <div className="relative mb-6">
        <Search className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-500" />
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search by name, email, or phone..."
          className="pl-10 max-w-md"
        />
      </div>

      {/* Customer register */}
      {loading ? (
        <div className="customers-table-loading" role="status">Loading customer accounts…</div>
      ) : filtered.length === 0 ? (
        <div className="customers-table-empty">
          <UserPlus className="w-5 h-5" aria-hidden="true" />
          <span>{search ? "No customers match this search." : "No customer accounts yet."}</span>
        </div>
      ) : (
        <div className="customers-table-wrap">
          <table className="customers-table">
            <thead>
              <tr>
                <th scope="col" className="customers-select-column">
                  <input type="checkbox" checked={selectAll} onChange={() => setSelectAll(!selectAll)} aria-label={selectAll ? "Deselect all customers" : "Select all customers"} />
                </th>
                <th scope="col">Customer</th>
                <th scope="col">Contact</th>
                <th scope="col">Service</th>
                <th scope="col">Node</th>
                <th scope="col">Status</th>
                <th scope="col">Balance</th>
                <th scope="col">Session</th>
                <th scope="col" className="customers-actions-column">Actions</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((c) => {
                const balance = Number(c.outstanding_balance) || 0;
                return (
                  <tr key={c.id}>
                    <td className="customers-select-column">
                      <input type="checkbox" checked={selectedIds.has(c.id)} onChange={() => toggleSelect(c.id)} aria-label={`Select ${c.name}`} />
                    </td>
                    <td>
                      <button type="button" className="customer-name-link" onClick={() => navigate(`/billing-customers/${c.id}`)}>
                        <span>{c.name}</span>
                        <small>{c.account_number || "No account number"}</small>
                      </button>
                    </td>
                    <td>
                      <span className="customer-contact-primary">{c.phone || "—"}</span>
                      <small className="customer-contact-secondary">{c.email || "No email"}</small>
                    </td>
                    <td>
                      <span className="customer-contact-primary">{c.subscription?.plan?.name || c.plan_name || "No active plan"}</span>
                      <small className="customer-contact-secondary">{Number(c.subscription_count) || 0} subscription(s)</small>
                    </td>
                    <td>
                      <span className="customer-contact-primary">
                        {branches.find((b) => b.id === c.branch_id)?.name || "Unassigned"}
                      </span>
                    </td>
                    <td>
                      <span
                        className={`customer-status-badge ${c.status === "active" ? "is-active" : c.status === "suspended" && presence[c.id]?.is_online ? "is-suspended" : c.status === "suspended" ? "is-suspended" : "is-inactive"}`}
                        title={c.status === "suspended" && presence[c.id]?.is_online ? "Suspended — connected to payment wall" : c.status || "unknown"}
                      >
                        {c.status === "suspended" && presence[c.id]?.is_online ? "Suspended · Online" : c.status || "unknown"}
                      </span>
                    </td>
                    <td><span className={`customer-balance ${balance > 0 ? "has-balance" : "clear-balance"}`}>{settings.currency_symbol || settings.currency || "KES"} {balance.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span></td>
                    <td><PresenceBadge presence={presence[c.id]} now={presenceNow} /></td>
                    <td className="customers-actions-column">
                      <div className="customer-row-actions">
                        <Button variant="outline" size="sm" onClick={() => navigate(`/portal/${c.id}`)} title="Open customer portal" aria-label={`Open ${c.name} portal`}><ExternalLink className="w-3.5 h-3.5" /></Button>
                        <Button variant="outline" size="sm" onClick={() => setStkTarget(c)} title="Send M-Pesa STK Push" aria-label={`Request M-Pesa payment from ${c.name}`}><Smartphone className="w-3.5 h-3.5" /></Button>
                        <Button variant="outline" size="sm" onClick={() => editCustomer(c)} title="Edit customer" aria-label={`Edit ${c.name}`}><Pencil className="w-3.5 h-3.5" /></Button>
                        <Button variant="outline" size="sm" onClick={() => handleGenerateLogin(c)} title="Generate new portal login" aria-label={`Generate new login for ${c.name}`}><KeyRound className="w-3.5 h-3.5" /></Button>
                        <Button variant="outline" size="sm" onClick={() => handleDelete(c.id)} title="Delete customer" aria-label={`Delete ${c.name}`}><Trash2 className="w-3.5 h-3.5" /></Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {/* Form Modal */}
      {showForm && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50">
          <Card className="card-glow w-full max-w-2xl max-h-[90vh] overflow-y-auto">
            <CardHeader className="border-b border-zinc-800">
              <div className="flex items-center justify-between">
                <div>
                  <CardTitle>
                    {editing ? "Edit Customer" : "New Customer"}
                  </CardTitle>
                  <p className="text-sm text-zinc-400 mt-0.5">
                    {editing
                      ? "Update customer details"
                      : "Add a new subscriber to your network"}
                  </p>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setShowForm(false)}
                >
                  <X className="w-5 h-5" />
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleSubmit} className="space-y-4 pt-6">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <Label htmlFor="customer-name">Name *</Label>
                    <Input
                      id="customer-name"
                      required
                      value={form.name}
                      onChange={(e) => {
                        const newName = e.target.value;
                        if (!editing && !form.account_number) {
                          const newAccountNum =
                            generateAccountNumber(customers);
                          setForm({
                            ...form,
                            name: newName,
                            account_number: newAccountNum,
                          });
                        } else {
                          setForm({ ...form, name: newName });
                        }
                      }}
                      placeholder="John Kamau"
                    />
                  </div>
                  <div>
                    <Label htmlFor="account-number">Account Number</Label>
                    <Input
                      id="account-number"
                      value={
                        form.account_number || generateAccountNumber(customers)
                      }
                      onChange={(e) =>
                        setForm({ ...form, account_number: e.target.value })
                      }
                      className="font-mono"
                      placeholder="Auto-generated"
                    />
                    <p className="text-xs text-zinc-500 mt-1">
                      Auto-generated from name
                    </p>
                  </div>
                  <div>
                    <Label htmlFor="email">Email</Label>
                    <Input
                      id="email"
                      type="email"
                      value={form.email}
                      onChange={(e) =>
                        setForm({ ...form, email: e.target.value })
                      }
                      placeholder="john@example.com"
                    />
                  </div>
                  <div>
                    <Label htmlFor="phone">Phone</Label>
                    <Input
                      id="phone"
                      value={form.phone}
                      onChange={(e) =>
                        setForm({ ...form, phone: e.target.value })
                      }
                      placeholder="+254712345678"
                    />
                  </div>
                  <div>
                    <Label htmlFor="id-number">ID Number</Label>
                    <Input
                      id="id-number"
                      value={form.id_number}
                      onChange={(e) =>
                        setForm({ ...form, id_number: e.target.value })
                      }
                    />
                  </div>
                  <div>
                    <Label htmlFor="city">City</Label>
                    <Input
                      id="city"
                      value={form.city}
                      onChange={(e) =>
                        setForm({ ...form, city: e.target.value })
                      }
                      placeholder="Nairobi"
                    />
                  </div>
                  <div>
                    <Label htmlFor="country">Country</Label>
                    <Input
                      id="country"
                      value={form.country}
                      onChange={(e) =>
                        setForm({ ...form, country: e.target.value })
                      }
                      placeholder="Kenya"
                    />
                  </div>
                  <div>
                    <Label htmlFor="node">Node / Site</Label>
                    <select
                      id="node"
                      value={form.branch_id}
                      onChange={(e) =>
                        setForm({ ...form, branch_id: e.target.value })
                      }
                      className="modern-input w-full"
                    >
                      <option value="">Unassigned</option>
                      {branches.map((branch) => (
                        <option key={branch.id} value={branch.id}>
                          {branch.name}
                          {branch.city ? ` · ${branch.city}` : ""}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="col-span-2">
                    <Label htmlFor="address">Address</Label>
                    <Input
                      id="address"
                      value={form.address}
                      onChange={(e) =>
                        setForm({ ...form, address: e.target.value })
                      }
                      placeholder="Street address"
                    />
                  </div>
                  <div>
                    <Label htmlFor="lat">Latitude</Label>
                    <Input
                      id="lat"
                      value={form.lat}
                      onChange={(e) =>
                        setForm({ ...form, lat: e.target.value })
                      }
                      placeholder="-1.2921"
                    />
                  </div>
                  <div>
                    <Label htmlFor="lng">Longitude</Label>
                    <Input
                      id="lng"
                      value={form.lng}
                      onChange={(e) =>
                        setForm({ ...form, lng: e.target.value })
                      }
                      placeholder="36.8219"
                    />
                  </div>
                  <div className="col-span-2 flex items-end">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={geocodeAddress}
                      className="text-xs"
                    >
                      <Search className="w-3 h-3 mr-1" /> Find Coordinates from
                      Address
                    </Button>
                  </div>
                  <div className="col-span-2 flex items-end gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={toggleMapPicker}
                      className={`text-xs ${showMapPicker ? "bg-blue-600/20 border-blue-500/50 text-blue-400" : ""}`}
                    >
                      <MapPin className="w-3 h-3 mr-1" />{" "}
                      {showMapPicker ? "Hide Map" : "Pick from Map"}
                    </Button>
                  </div>
                  {showMapPicker && (
                    <div className="col-span-2">
                      <div
                        ref={mapPickerRef}
                        className="w-full h-48 rounded border border-zinc-700 z-0"
                      />
                      <p className="text-xs text-zinc-500 mt-1">
                        Click on the map to set customer location
                      </p>
                    </div>
                  )}
                  <div>
                    <Label htmlFor="plan">Service Plan</Label>
                    <select
                      id="plan"
                      value={form.plan_id}
                      onChange={(e) =>
                        setForm({ ...form, plan_id: e.target.value })
                      }
                      className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                    >
                      <option value="">No plan (create customer only)</option>
                      {servicePlans
                        .filter((p) => p.is_active !== false)
                        .map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name} — KES {p.price}/mo ({p.speed_up}/
                            {p.speed_down})
                          </option>
                        ))}
                    </select>
                  </div>
                  <div>
                    <Label htmlFor="status">Status</Label>
                    <select
                      id="status"
                      value={form.status}
                      onChange={(e) =>
                        setForm({ ...form, status: e.target.value })
                      }
                      className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background"
                    >
                      <option value="active">Active</option>
                      <option value="inactive">Inactive</option>
                      <option value="suspended">Suspended</option>
                    </select>
                  </div>
                  <div>
                    <Label htmlFor="fup-profile">FUP Profile</Label>
                    <select
                      id="fup-profile"
                      value={form.fup_profile_id}
                      onChange={(e) =>
                        setForm({ ...form, fup_profile_id: e.target.value })
                      }
                      className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background"
                    >
                      <option value="">No FUP Profile</option>
                      {fupProfiles
                        .filter((f) => f.is_active)
                        .map((f) => (
                          <option key={f.id} value={f.id}>
                            {f.name} ({f.data_limit} {f.data_limit_unit})
                          </option>
                        ))}
                    </select>
                  </div>
                  <div className="col-span-2">
                    <Label htmlFor="notes">Notes</Label>
                    <textarea
                      id="notes"
                      value={form.notes}
                      onChange={(e) =>
                        setForm({ ...form, notes: e.target.value })
                      }
                      rows="2"
                      className="flex min-h-[80px] w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background resize-none"
                      placeholder="Internal notes about this customer..."
                    />
                  </div>
                </div>
                <div className="flex gap-3 pt-4 border-t border-zinc-800">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setShowForm(false)}
                    className="flex-1"
                  >
                    Cancel
                  </Button>
                  <Button type="submit" className="btn-gradient-primary flex-1">
                    {editing ? "Update Customer" : "Create Customer"}
                  </Button>
                </div>
              </form>
            </CardContent>
          </Card>
        </div>
      )}

      {/* Portal URL Modal */}
      {portalUrl && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50">
          <Card className="card-glow w-full max-w-md">
            <CardHeader className="border-b border-zinc-800">
              <div className="flex items-center justify-between">
                <div>
                  <CardTitle className="text-lg">Customer Portal URL</CardTitle>
                  <p className="text-sm text-zinc-400 mt-0.5">
                    Share this link with your customer
                  </p>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setPortalUrl(null)}
                >
                  <X className="w-5 h-5" />
                </Button>
              </div>
            </CardHeader>
            <CardContent className="pt-6">
              <div className="bg-zinc-800 rounded-lg p-4 mb-4">
                <div className="text-sm text-zinc-400 mb-2">Portal Link</div>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    readOnly
                    value={portalUrl}
                    className="flex-1 bg-zinc-900 border border-zinc-700 rounded px-3 py-2 text-sm text-white font-mono"
                  />
                  <Button
                    size="sm"
                    onClick={() => {
                      navigator.clipboard.writeText(portalUrl);
                      toast.success("URL copied to clipboard");
                    }}
                  >
                    Copy
                  </Button>
                </div>
              </div>

              {portalCredentials && (
                <div className="bg-zinc-800 rounded-lg p-4 mb-4">
                  <div className="text-sm text-zinc-400 mb-3">
                    Portal Credentials
                  </div>
                  <div className="space-y-3">
                    <div>
                      <div className="text-xs text-zinc-500 mb-1">Username</div>
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          readOnly
                          value={portalCredentials.username}
                          className="flex-1 bg-zinc-900 border border-zinc-700 rounded px-3 py-2 text-sm text-white font-mono"
                        />
                        <Button
                          size="sm"
                          onClick={() => {
                            navigator.clipboard.writeText(
                              portalCredentials.username,
                            );
                            toast.success("Username copied to clipboard");
                          }}
                        >
                          Copy
                        </Button>
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-zinc-500 mb-1">Password</div>
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          readOnly
                          value={portalCredentials.password}
                          className="flex-1 bg-zinc-900 border border-zinc-700 rounded px-3 py-2 text-sm text-white font-mono"
                        />
                        <Button
                          size="sm"
                          onClick={() => {
                            navigator.clipboard.writeText(
                              portalCredentials.password,
                            );
                            toast.success("Password copied to clipboard");
                          }}
                        >
                          Copy
                        </Button>
                      </div>
                    </div>
                    {portalCredentials.pin && (
                      <div>
                        <div className="text-xs text-zinc-500 mb-1">Portal PIN (phone + PIN login)</div>
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            readOnly
                            value={portalCredentials.pin}
                            className="flex-1 bg-zinc-900 border border-zinc-700 rounded px-3 py-2 text-sm text-white font-mono"
                          />
                          <Button
                            size="sm"
                            onClick={() => {
                              navigator.clipboard.writeText(portalCredentials.pin);
                              toast.success("PIN copied to clipboard");
                            }}
                          >
                            Copy
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}

              <div className="bg-blue-500/10 border border-blue-500/20 rounded-lg p-3">
                <p className="text-sm text-blue-300">
                  <strong>Note:</strong> This link expires in 30 days. You can
                  regenerate it anytime from the customer details page.
                </p>
              </div>
              <div className="flex gap-3 pt-4">
                <Button
                  variant="outline"
                  onClick={() => window.open(portalUrl, "_blank")}
                  className="flex-1"
                >
                  Open Portal
                </Button>
                <Button
                  onClick={() => {
                    setPortalUrl(null);
                    setPortalCredentials(null);
                  }}
                  className="btn-gradient-primary flex-1"
                >
                  Close
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      )}
    </div>

      {/* M-Pesa STK Push Modal — triggered from customer card 📱 button */}
      <MpesaStkModal
        open={!!stkTarget}
        onClose={() => setStkTarget(null)}
        onSuccess={() => { setStkTarget(null); fetchCustomers(); }}
        customer={stkTarget}
        invoice={null}
        defaultAmount={undefined}
      />

      {/* Airtel Money Modal */}
      <AirtelStkModal
        open={!!airtelTarget}
        onClose={() => setAirtelTarget(null)}
        onSuccess={() => { setAirtelTarget(null); fetchCustomers(); }}
        customer={airtelTarget}
        invoice={null}
      />

      {/* MTN Mobile Money Modal */}
      <MtnStkModal
        open={!!mtnTarget}
        onClose={() => setMtnTarget(null)}
        onSuccess={() => { setMtnTarget(null); fetchCustomers(); }}
        customer={mtnTarget}
        invoice={null}
      />

      {/* Paystack Modal */}
      <PaystackModal
        open={!!paystackTarget}
        onClose={() => setPaystackTarget(null)}
        onSuccess={() => { setPaystackTarget(null); fetchCustomers(); }}
        customer={paystackTarget}
        invoice={null}
      />
    </>
  );
}
