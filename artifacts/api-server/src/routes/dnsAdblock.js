const express = require("express");
const service = require("../services/dnsAdblockService");
const router = express.Router();
const feedHandler = async (req,res) => { try { const feed=await service.verifyFeed(req.params.id,req.params.token); if(!feed)return res.status(404).end(); res.set({"Content-Type":"text/plain; charset=utf-8","Cache-Control":"no-store, max-age=0",ETag:`\"${feed.sha256}\"`,"X-Content-Type-Options":"nosniff"}); return res.send(feed.text); } catch(error) { return res.status(500).end(); } };
router.handleFeed = feedHandler;
const db = () => global.db || require("../db/memory");
const tenant = (req) => req.tenantId || req.user?.tenant_id || "00000000-0000-0000-0000-000000000001";
const adminOnly = (req,res,next) => req.user?.role === "admin" ? next() : res.status(403).json({error:"Administrator access required"});
const subscriberPermission = (req,res,next) => { if(req.customerId)return next(); const p=req.user?.role==="admin"?"*":(require("../middleware/auth").PERMISSIONS[req.user?.role]||[]); return p.includes("*")||p.includes("network:write")||p.includes("customers:write") ? next() : res.status(403).json({error:"Insufficient permissions"}); };
const wrap = (fn) => async(req,res)=>{try{await fn(req,res);}catch(e){res.status(e.status||500).json({error:e.message});}};
// Curated sites that can be blocked individually from the UI.
const SITE_CATALOG = [
  { id: "tiktok", name: "TikTok", domains: ["tiktok.com", "www.tiktok.com", "byteimg.com", "tiktokcdn.com"] },
  { id: "facebook", name: "Facebook", domains: ["facebook.com", "www.facebook.com", "fb.com", "facebook.net", "fbcdn.net"] },
  { id: "instagram", name: "Instagram", domains: ["instagram.com", "www.instagram.com", "cdninstagram.com"] },
  { id: "youtube", name: "YouTube", domains: ["youtube.com", "www.youtube.com", "youtube-nocookie.com", "ytimg.com", "googlevideo.com"] },
  { id: "x", name: "X / Twitter", domains: ["twitter.com", "www.twitter.com", "x.com", "twimg.com"] },
  { id: "whatsapp", name: "WhatsApp Web", domains: ["web.whatsapp.com"] },
  { id: "telegram", name: "Telegram Web", domains: ["web.telegram.org"] },
  { id: "snapchat", name: "Snapchat", domains: ["snapchat.com", "www.snapchat.com"] },
  { id: "reddit", name: "Reddit", domains: ["reddit.com", "www.reddit.com", "redd.it"] },
  { id: "linkedin", name: "LinkedIn", domains: ["linkedin.com", "www.linkedin.com"] },
  { id: "netflix", name: "Netflix", domains: ["netflix.com", "www.netflix.com"] },
  { id: "discord", name: "Discord", domains: ["discord.com", "discordapp.com"] },
  { id: "pinterest", name: "Pinterest", domains: ["pinterest.com", "www.pinterest.com", "pinimg.com"] },
  { id: "roblox", name: "Roblox", domains: ["roblox.com", "www.roblox.com"] },
  { id: "gaming", name: "Gaming / Steam", domains: ["steampowered.com", "steamcommunity.com", "epicgames.com"] },
  { id: "pornhub", name: "Pornhub", domains: ["pornhub.com", "www.pornhub.com", "pornhub.net", "phncdn.com"] },
  { id: "xvideos", name: "XVideos", domains: ["xvideos.com", "www.xvideos.com", "xvideos-cdn.com"] },
  { id: "xhamster", name: "xHamster", domains: ["xhamster.com", "www.xhamster.com", "xhamster.desi"] },
  { id: "xnxx", name: "XNXX", domains: ["xnxx.com", "www.xnxx.com"] },
  { id: "redtube", name: "RedTube", domains: ["redtube.com", "www.redtube.com"] },
  { id: "youporn", name: "YouPorn", domains: ["youporn.com", "www.youporn.com"] },
  { id: "tube8", name: "Tube8", domains: ["tube8.com", "www.tube8.com"] },
  { id: "spankbang", name: "SpankBang", domains: ["spankbang.com", "www.spankbang.com"] },
  { id: "chaturbate", name: "Chaturbate", domains: ["chaturbate.com", "www.chaturbate.com"] },
  { id: "livejasmin", name: "LiveJasmin", domains: ["livejasmin.com", "www.livejasmin.com"] },
  { id: "doh", name: "Encrypted DNS (DoH)", domains: ["dns.google", "cloudflare-dns.com", "mozilla.cloudflare-dns.com", "dns.adguard.com", "dns.quad9.net", "doh.pub", "doh.dns.sb", "dns.cloudflare.com"] },
];

router.get("/site-catalog", adminOnly, wrap(async (_req, res) => res.json(SITE_CATALOG)));
router.get("/overview",adminOnly,wrap(async(req,res)=>res.json(await service.dashboard(tenant(req)))));
router.get("/sources",adminOnly,wrap(async(req,res)=>res.json(await service.listSources(tenant(req)))));
router.get("/sources/:id/history",adminOnly,wrap(async(req,res)=>res.json(await service.sourceHistory(tenant(req),req.params.id))));
router.post("/sources",adminOnly,wrap(async(req,res)=>res.status(201).json(await service.createSource(tenant(req),req.body||{}))));
router.put("/sources/:id",adminOnly,wrap(async(req,res)=>res.json(await service.updateSource(tenant(req),req.params.id,req.body||{}))));
router.delete("/sources/:id",adminOnly,wrap(async(req,res)=>res.json(await service.deleteSource(tenant(req),req.params.id))));
router.post("/refresh",adminOnly,wrap(async(req,res)=>{const snapshot=await service.fetchSources(tenant(req));const configs=await db().query("SELECT id FROM dns_adblock_router_configs WHERE tenant_id=$1 AND enabled=true",[tenant(req)]);const results=[];for(const c of configs.rows||[])results.push(await service.syncRouter(req,c.id,{snapshot,reason:"manual_update"}));res.json({domain_count:snapshot.domains.length,source_failures:snapshot.failures,routers:results,success:results.every(x=>x.success)});}));
router.get("/routers",adminOnly,wrap(async(req,res)=>res.json(await service.routerStatus(tenant(req)))));
router.get("/routers/:id/settings",adminOnly,wrap(async(req,res)=>res.json(await service.getRouterConfig(tenant(req),req.params.id))));
router.post("/routers/:connectionId/discover",adminOnly,wrap(async(req,res)=>res.json(await service.discoverRouter(req,req.params.connectionId))));
router.put("/routers/:connectionId",adminOnly,wrap(async(req,res)=>res.json(await service.setRouter(req,req.params.connectionId,req.body||{}))));
router.post("/routers/:id/check",adminOnly,wrap(async(req,res)=>res.json(await service.checkRouter(req,req.params.id))));
router.post("/routers/:id/disable",adminOnly,wrap(async(req,res)=>res.json(await service.disableRouter(req,req.params.id))));
router.post("/routers/:id/sync",adminOnly,wrap(async(req,res)=>{const snapshot=await service.fetchSources(tenant(req));const result=await service.syncRouter(req,req.params.id,{snapshot,reason:"manual_sync"});res.status(result.success?200:502).json(result);}));
router.get("/policies",adminOnly,wrap(async(req,res)=>res.json(await service.listPolicies(tenant(req)))));
router.get("/customers",adminOnly,wrap(async(req,res)=>res.json(await service.eligibleCustomers(tenant(req)))));
router.get("/customer-policy",subscriberPermission,wrap(async(req,res)=>{if(!req.customer?.id)return res.status(401).json({error:"Customer portal authentication required"});res.json(await service.getCustomerPolicySummary(req.customer.id));}));
router.put("/customer-policy",subscriberPermission,wrap(async(req,res)=>{if(!req.customer?.id)return res.status(401).json({error:"Customer portal authentication required"});const r=await service.setCustomerSelfService(req.customer.id,req.body?.enabled);res.json(r);}));
router.post("/policies",adminOnly,wrap(async(req,res)=>res.status(201).json(await service.upsertPolicy(req,req.body||{}))));
router.put("/policies/:id",adminOnly,wrap(async(req,res)=>res.json(await service.updatePolicy(req,req.params.id,req.body||{}))));
router.get("/groups",adminOnly,wrap(async(req,res)=>res.json(await service.listGroups(tenant(req)))));
router.post("/groups",adminOnly,wrap(async(req,res)=>res.status(201).json(await service.createGroup(tenant(req),req.body||{}))));
router.put("/groups/:id",adminOnly,wrap(async(req,res)=>res.json(await service.updateGroup(tenant(req),req.params.id,req.body||{}))));
router.delete("/groups/:id",adminOnly,wrap(async(req,res)=>res.json(await service.deleteGroup(tenant(req),req.params.id))));
router.get("/domains",adminOnly,wrap(async(req,res)=>res.json(await service.listDomains(tenant(req)))));
router.post("/domains",adminOnly,wrap(async(req,res)=>res.status(201).json(await service.upsertDomain(tenant(req),req.body||{},req.user?.id))));
router.delete("/domains/:id",adminOnly,wrap(async(req,res)=>res.json(await service.deleteDomain(tenant(req),req.params.id))));
router.get("/logs",adminOnly,wrap(async(req,res)=>res.json(await service.syncLogs(tenant(req),Math.min(500,Math.max(1,Number(req.query.limit)||100))))));
module.exports=router;
