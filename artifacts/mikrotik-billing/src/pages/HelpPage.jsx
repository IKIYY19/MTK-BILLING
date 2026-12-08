import React from "react";
import { BookOpen, MessageCircle, ShieldCheck, CreditCard } from "lucide-react";

const topics = [
  {
    icon: CreditCard,
    title: "Plan & billing",
    body: "Your 5-day trial, monthly plan, client/revenue limits and M-Pesa payment history are under Plan & Billing in the sidebar.",
  },
  {
    icon: ShieldCheck,
    title: "Account & security",
    body: "Change your password in Account Settings. For help with access, contact your system administrator.",
  },
];

export function HelpPage() {
  return (
    <div className="p-6 lg:p-8 max-w-4xl mx-auto overflow-y-auto h-full">
      <div className="flex items-center gap-3 mb-6">
        <BookOpen className="w-7 h-7 text-blue-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Help &amp; Support</h1>
          <p className="text-zinc-400 text-sm mt-1">
            Quick answers for Giraffe Networks billing
          </p>
        </div>
      </div>

      <div className="grid md:grid-cols-2 gap-4">
        {topics.map(({ icon: Icon, title, body }) => (
          <div
            key={title}
            className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-5"
          >
            <div className="flex items-center gap-2 text-white font-semibold mb-2">
              <Icon className="w-5 h-5 text-blue-400" /> {title}
            </div>
            <p className="text-sm text-zinc-400 leading-relaxed">{body}</p>
          </div>
        ))}
      </div>

      <div className="mt-6 rounded-2xl border border-zinc-800 bg-zinc-900/60 p-6">
        <div className="flex items-center gap-2 text-white font-semibold mb-3">
          <MessageCircle className="w-5 h-5 text-emerald-400" /> Contact support
        </div>
        <p className="text-sm text-zinc-400">
          WhatsApp: <span className="text-white">+254 746 447 739</span>
          <br />
          Email: <span className="text-white">support@giraffenetworks.online</span>
        </p>
        <p className="text-xs text-zinc-500 mt-4">
          When reporting a problem, include the time, the package name and any
          error message shown on screen.
        </p>
      </div>
    </div>
  );
}
