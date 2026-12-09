import React, { useState, useEffect } from "react";
import { Link, useNavigate } from "react-router-dom";
import axios from "axios";
import {
  Wifi,
  Building2,
  User,
  Phone,
  Mail,
  Lock,
  ArrowRight,
  Loader2,
} from "lucide-react";
import { useToast } from "../../hooks/useToast";
import { setAuth } from "../../lib/auth";

const API = import.meta.env.VITE_API_URL || "/api";

export function SignupPage() {
  const navigate = useNavigate();
  const toast = useToast();
  const [form, setForm] = useState({
    company: "",
    name: "",
    phone: "",
    email: "",
    password: "",
    confirm: "",
  });
  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [pendingEmail, setPendingEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [verifying, setVerifying] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [branding, setBranding] = useState({ company_name: "GIRAFFE NETWORKS", logo_url: "" });

  useEffect(() => {
    axios
      .get(`${API}/public/tenant-branding`)
      .then(({ data }) => setBranding(data))
      .catch(() => {});
  }, []);

  useEffect(() => {
    const verifyEmail = new URLSearchParams(window.location.search).get("verify");
    if (verifyEmail) {
      setPendingEmail(verifyEmail);
      setMessage(`Enter the 6-digit code sent to ${verifyEmail}.`);
    }
  }, []);

  useEffect(() => {
    const clientId = import.meta.env.VITE_GOOGLE_CLIENT_ID;
    if (clientId && !window.google?.accounts?.id) {
      const s = document.createElement("script");
      s.src = "https://accounts.google.com/gsi/client";
      document.head.appendChild(s);
    }
  }, []);

  const finish = (data) => {
    setAuth(data.token, data.user);
    toast.success(
      `Welcome to Giraffe Billing — your ${data.trial_days || 5}-day trial has started`,
    );
    navigate("/");
  };

  const handleGoogleSignup = async () => {
    const clientId = import.meta.env.VITE_GOOGLE_CLIENT_ID;
    if (!clientId) {
      setError("Google Sign-Up is not configured yet");
      return;
    }
    setGoogleLoading(true);
    setError("");

    const init = () => {
      window.google.accounts.id.initialize({
        client_id: clientId,
        callback: async (r) => {
          if (!r?.credential) {
            setError(
              "Google was blocked. Add https://billing.giraffenetworks.online to Authorized JavaScript origins in Google Cloud, then retry.",
            );
            setGoogleLoading(false);
            return;
          }
          try {
            const res = await axios.post(`${API}/auth/google`, {
              credential: r.credential,
              signup: true,
            });
            finish({ ...res.data, trial_days: 5 });
          } catch (err) {
            setError(
              err.response?.data?.error ||
                err.message ||
                "Google sign-up failed. Please try again.",
            );
            setGoogleLoading(false);
          }
        },
      });
      window.google.accounts.id.prompt();
    };

    if (window.google?.accounts?.id) {
      init();
    } else {
      const s = document.createElement("script");
      s.src = "https://accounts.google.com/gsi/client";
      s.onload = init;
      document.head.appendChild(s);
    }
  };

  const handleVerify = async (e) => {
    e.preventDefault();
    setError("");
    setVerifying(true);
    try {
      const { data } = await axios.post(`${API}/public/verify-email`, {
        email: pendingEmail,
        code: otp,
      });
      finish(data);
    } catch (err) {
      setError(err.response?.data?.error || "Verification failed");
    } finally {
      setVerifying(false);
    }
  };

  const handleResend = async () => {
    setError("");
    try {
      const { data } = await axios.post(`${API}/public/resend-otp`, {
        email: pendingEmail,
      });
      setMessage(data.message);
    } catch (err) {
      setError(err.response?.data?.error || "Could not resend the code");
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    if (form.password !== form.confirm) {
      setError("Passwords do not match");
      return;
    }
    if (form.password.length < 12) {
      setError("Password must be at least 12 characters");
      return;
    }
    setLoading(true);
    try {
      const { data } = await axios.post(`${API}/public/tenant-register`, {
        company: form.company,
        name: form.name,
        email: form.email,
        phone: form.phone,
        password: form.password,
      });
      if (data.requires_verification) {
        setPendingEmail(data.email);
        setMessage(data.message);
      } else {
        finish(data);
      }
    } catch (err) {
      setError(
        err.response?.data?.error ||
          err.message ||
          "Registration failed. Please try again.",
      );
      setLoading(false);
    }
  };

  const field = (icon, label, key, type = "text", placeholder = "") => (
    <div>
      <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-2">
        {label}
      </label>
      <div className="relative">
        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500">
          {icon}
        </span>
        <input
          type={type}
          value={form[key]}
          onChange={(e) => setForm({ ...form, [key]: e.target.value })}
          className="w-full pl-10 pr-4 py-3 bg-zinc-800/50 border border-zinc-700/50 rounded-xl text-white placeholder-zinc-500 focus:outline-none focus:ring-2 focus:border-transparent transition-all text-sm"
          placeholder={placeholder}
          required={key !== "phone"}
        />
      </div>
    </div>
  );

  return (
    <div className="relative min-h-screen bg-gradient-to-br from-zinc-900 via-zinc-900 to-zinc-800 flex items-center justify-center p-4">
      {branding.logo_url && (
        <div className="absolute inset-0 overflow-hidden pointer-events-none flex items-center justify-center">
          <img
            src={branding.logo_url}
            alt=""
            aria-hidden="true"
            className="w-[90%] max-w-[900px] opacity-[0.09] object-contain"
          />
        </div>
      )}
      <div className="w-full max-w-md relative z-10">
        <div className="text-center mb-8">
          <div className="w-16 h-16 mx-auto mb-4 rounded-2xl bg-gradient-to-br from-blue-500 to-violet-600 flex items-center justify-center shadow-lg shadow-blue-500/20">
            <Wifi className="w-8 h-8 text-white" />
          </div>
          <h1 className="text-3xl font-bold text-white">
            Start billing your customers
          </h1>
          <p className="text-zinc-400 mt-2">
            5 days free, then Ksh 500/month. Upgrade to unlimited for Ksh 1,000.
          </p>
        </div>

        <div className="bg-zinc-800/50 backdrop-blur border border-zinc-700/50 rounded-2xl p-8 space-y-4">
          {error && (
            <div className="bg-red-500/10 border border-red-500/30 rounded-lg p-3 text-sm text-red-400">
              {error}
            </div>
          )}

          {pendingEmail && (
            <form onSubmit={handleVerify} className="space-y-4">
              <div className="rounded-xl bg-blue-500/10 border border-blue-500/30 p-4 text-sm text-blue-300">
                {message}
              </div>
              <div>
                <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-2">
                  Verification code
                </label>
                <input
                  value={otp}
                  onChange={(e) => setOtp(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  inputMode="numeric"
                  autoFocus
                  placeholder="000000"
                  className="w-full px-4 py-3.5 bg-zinc-800/50 border border-zinc-700/50 rounded-xl text-white tracking-[0.4em] text-center text-xl placeholder-zinc-600 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  required
                />
              </div>
              <button
                type="submit"
                disabled={verifying}
                className="w-full flex items-center justify-center gap-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-60 text-white font-semibold py-3 px-4 rounded-xl text-sm"
              >
                {verifying ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  "Verify & start trial"
                )}
              </button>
              <button
                type="button"
                onClick={handleResend}
                className="w-full text-center text-sm text-zinc-400 hover:text-blue-400"
              >
                Resend code
              </button>
            </form>
          )}

          {!pendingEmail && (
          <>
          <button
            type="button"
            onClick={handleGoogleSignup}
            disabled={googleLoading}
            className="w-full flex items-center justify-center gap-3 bg-white hover:bg-gray-50 disabled:opacity-60 text-gray-700 font-semibold py-3 px-4 rounded-xl border border-gray-200 transition-all text-sm"
          >
            {googleLoading ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <svg className="w-4 h-4" viewBox="0 0 24 24">
                <path
                  fill="#4285F4"
                  d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 01-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z"
                />
                <path
                  fill="#34A853"
                  d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                />
                <path
                  fill="#FBBC05"
                  d="M5.84 14.1a6.6 6.6 0 010-4.2V7.06H2.18a11 11 0 000 9.88l3.66-2.84z"
                />
                <path
                  fill="#EA4335"
                  d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84C6.71 7.31 9.14 5.38 12 5.38z"
                />
              </svg>
            )}
            Sign up with Google
          </button>

          <div className="flex items-center gap-3 text-zinc-500 text-xs">
            <div className="h-px bg-zinc-700 flex-1" />
            or sign up with email
            <div className="h-px bg-zinc-700 flex-1" />
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            {field(<Building2 className="w-4 h-4" />, "ISP / Company name", "company", "text", "Giraffe Networks")}
            {field(<User className="w-4 h-4" />, "Your full name", "name", "text", "John Doe")}
            {field(<Phone className="w-4 h-4" />, "Phone (for M-Pesa payments)", "phone", "tel", "0712 345 678")}
            {field(<Mail className="w-4 h-4" />, "Email", "email", "email", "you@yourisp.com")}
            {field(<Lock className="w-4 h-4" />, "Password (12+ characters)", "password", "password", "••••••••••••")}
            {field(<Lock className="w-4 h-4" />, "Confirm password", "confirm", "password", "••••••••••••")}

            <button
              type="submit"
              disabled={loading}
              className="w-full flex items-center justify-center gap-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-60 text-white font-semibold py-3 px-4 rounded-xl transition-all text-sm"
            >
              {loading ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <>
                  Start 5-day trial <ArrowRight className="w-4 h-4" />
                </>
              )}
            </button>
          </form>
          </>
          )}

          <div className="pt-2 text-center text-sm text-zinc-500">
            Already have an account?{" "}
            <Link to="/login" className="font-semibold text-blue-400 hover:underline">
              Sign in to portal
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
