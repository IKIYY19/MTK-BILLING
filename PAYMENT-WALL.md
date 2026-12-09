# PPPoE payment wall for suspended accounts

By default a suspended PPPoE account is rejected by RADIUS (`Auth-Type :=
Reject`) and gets no IP address. That means we cannot redirect its browser to
the payment page.

With the payment wall enabled, a suspended account is still accepted, but it is
placed in a restricted MikroTik profile that:

- assigns an address from a small isolated pool (`10.250.0.2-254` by default),
- allows DNS to the router,
- allows traffic only to the payment portal address,
- redirects plain HTTP (port 80) to the portal,
- rejects all other traffic,
- is rate-limited to 64k/64k by default.

The customer receives the pay-link SMS when suspended, and **service is restored
automatically as soon as payment is confirmed** — the active sync removes the
user from the payment-wall group and restores the normal plan profile.

## Enable

In Dokploy → MTK Billing Stack → Environment:

```
PPPOE_PAYMENT_WALL_ENABLED=true
PAYMENT_WALL_URL=http://192.168.100.19:5080/hotspot
PAYMENT_WALL_IP=192.168.100.19
```

`PAYMENT_WALL_IP` must be an IP that suspended clients can reach; use it when
`PAYMENT_WALL_URL` contains a hostname that RouterOS cannot resolve in the
restricted network.

Optional tuning:

```
PAYMENT_WALL_SUBNET=10.250.0
PAYMENT_WALL_RATE_LIMIT=64k/64k
```

Save and redeploy. The router-side pool, profile, address-list and firewall
rules are created automatically the first time an account is suspended.

## Important notes

- This is **opt-in** because it changes what a suspended account receives.
  Leave it `false` if you prefer a hard disconnect.
- HTTPS (port 443) cannot be redirected to an HTTP portal without a TLS
  certificate for the requested hostname. Customers should use the HTTP pay
  link sent by SMS, or the portal URL directly.
- The walled-in subnet must not overlap your normal LAN or PPPoE pools.
- For a remote router behind NAT, set `PAYMENT_WALL_IP` to a locally reachable
  portal address at that site; otherwise clients will have no local pay page.
  Use one billing stack per site or a per-site portal (planned separately).
