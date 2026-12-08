# Linking a remote MikroTik router behind NAT/CGNAT

When the router has no public IP and no UDP port can be forwarded, the app
reaches it through **Tailscale**. An always-on device at the remote site
advertises the router's LAN subnet; a Tailscale sidecar in Dokploy joins the
same tailnet and shares the app container's network namespace.

## 1. Tailscale account

1. Sign in at <https://login.tailscale.com/admin>.
2. **Settings → Keys → Generate auth key**. Make it reusable and note its expiry.
3. Copy the key (or add it to Dokploy directly as `TS_AUTHKEY`).

## 2. Remote-site device (Linux / Raspberry Pi)

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo sysctl -w net.ipv4.ip_forward=1
echo 'net.ipv4.ip_forward = 1' | sudo tee -a /etc/sysctl.d/99-tailscale.conf
sudo tailscale up \
  --authkey=tskey-auth-XXXX \
  --advertise-routes=192.168.88.0/24 \
  --snat-subnet-routes=false
```

Replace `192.168.88.0/24` with the router's actual LAN subnet. Then in the
Tailscale admin console, find that device and **approve the subnet route** under
"Edit route settings". The device must stay powered on.

## 3. Dokploy environment

In Dokploy → MTK Billing Stack → Environment:

```
COMPOSE_PROFILES=tunnel,tailscale
TS_AUTHKEY=tskey-auth-XXXX
TS_HOSTNAME=mtk-billing
```

`TS_ROUTES` is not needed on the Dokploy side (it does not advertise routes).
Save and redeploy. The `tailscale` sidecar is disabled unless
`COMPOSE_PROFILES` includes `tailscale`, so the existing stack is untouched
until you enable it.

Get the Dokploy tailnet IP (run inside the app container):

```bash
tailscale ip -4
```

## 4. RouterOS configuration

On the remote router, allow the Dokploy tailnet IP to use the API:

```routeros
/ip service set api disabled=no port=8728
/ip firewall filter add chain=input protocol=tcp dst-port=8728 \
  src-address=<DOKPLOY_TAILSCALE_IP>/32 action=accept place-before=0 comment="billing tailscale"
```

## 5. Link the router in the billing app

Go to **Router Link**, choose the direct API method, and use the router's LAN
IP (e.g. `192.168.88.1`) with port `8728` and the API credentials. The app now
reaches it over the tailnet. RADIUS and provisioning work the same as for a
local router.

## Notes

- If the remote subnet overlaps your Dokploy LAN, change one of them —
  overlapping routes cannot be advertised reliably.
- `--snat-subnet-routes=false` is required so the router sees the real
  tailnet source IP in `available-from`.
- Keep the auth key out of source control. Add it only in Dokploy's environment.
