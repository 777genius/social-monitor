# X collector: one stable proxy per account

Research of 2026-12-18. Facts below come from the cited pages; items marked
"assumption" are ours and not verified. Prices change often, so re-check before buying.

## Why

All X accounts of the collector leave through one datacenter IP of the worker, so X can link
them. Per-account TLS fingerprints (`account_fingerprint.py`) do not hide the IP. Each
account should keep one fixed IP (static, not rotating) that is not shared with other
customers.

## Which proxy type

- Datacenter: [Dev.to](https://dev.to/helperx/residential-proxies-for-web-automation-what-we-learned-running-500-accounts-3ej6)
  says X "blocks most of them within hours" for logged-in accounts. A
  [Proxyway benchmark](https://proxyway.com/best-twitter-proxy) of public pages found datacenter
  often as good as residential, but it does not cover logged-in sessions.
- Static residential / ISP: the recommended middle ground ([ProxyWing](https://proxywing.com/blog/how-to-use-twitter-with-a-proxy-safe-setup-best-proxy-types),
  [IPRoyal](https://iproyal.com/blog/best-twitter-proxies/)). Rotation per request looks more suspicious than one fixed IP.
- Mobile: "gold standard, but expensive and sometimes slow" (Dev.to), $20-50 per month. Too much for our volume.
- No independent data on bans by proxy type was found, only vendor blogs and forums.
  Proxies do not make automation allowed by the X rules.

## Shared, private, dedicated

The word matters more than the price. Webshare static residential comes in three tiers
([product page](https://www.webshare.io/static-residential-proxy)): Shared ("used by multiple
customers"), Private ("shared with 1-2 users"), Dedicated ("assigned exclusively to you").
The cheap "$6 for 20 IPs" plan is the shared tier ([help](https://help.webshare.io/en/articles/8625115-what-are-the-static-residential-proxies)
calls them "shared proxies"), so another customer's behaviour can taint the IP. The Dedicated price
is not on the pricing page; a third-party review quotes about $2.10 per IP (unverified).

## Offers checked

| Provider | Price per IP per month | Notes | Source |
|---|---|---|---|
| Webshare static residential (shared) | $0.30, minimum 20 IPs ($6) | 250 GB included, HTTP and SOCKS5, Google sign-up, cards, Google Pay | [pricing](https://www.webshare.io/pricing) |
| Webshare free plan | free | 10 shared datacenter proxies, 1 GB per month, no card. Not stated whether the 1 GB is total or per proxy | [help](https://help.webshare.io/en/articles/8375287-do-you-offer-proxies-for-free) |
| Evomi static residential | Shared $1.00, Private $2.50, Virgin $4.50 | Tiers differ by how many customers used the IP before; no data meter; HTTP, HTTPS, SOCKS5; subscription only | [pricing](https://evomi.com/pricing) |
| IPRoyal ISP | about $3.00 | HTTP(S), SOCKS5, user and password, 31+ countries | [ISP](https://iproyal.com/isp-proxies/) |
| ProxyWing ISP | $3.00 for 1 IP | 11 countries | [prices](https://proxywing.com/prices/isp) |
| Proxy-Seller ISP | from $0.98 | protocols and countries not found | [site](https://proxy-seller.com/) |

Free options do not fit: public proxies can read cookies and `auth_token`, Tor and Cloudflare
WARP do not pin an IP to an account, and an own VPS starts at about EUR 5.49
([Hetzner](https://www.hetzner.com/cloud/)). No independent reviews of ban rates on X were found for any provider.

## Traffic

Assumption, not measured: a search page of 20 posts is about 50 KB, so 200 requests a day per
account is about 300 MB a month, and 4 accounts need about 1.2 GB. The free 1 GB plan is not enough.

## How it is wired

- Per account: put the proxy into the account record (`proxy` in `cookies.json`, `proxy_json` in the
  Scweet database), format `http://USER:PASSWORD@HOST:PORT` ([Scweet README](https://github.com/Altimis/Scweet)).
  A static IP needs no sticky-session syntax: every IP has its own host and port.
- One shared proxy: `X_COLLECTOR_SCWEET_PROXY` (`config.py`). The `{session}` template of Scweet
  may change the IP between runs (assumption), so it is not suitable for fixed identities.
- curl_cffi takes `proxies={"http": url, "https": url}`; SOCKS5 uses the `socks5://` scheme (not verified).

## Check after buying

1. The IP type is ISP or residential, not hosting (ASN lookup).
2. The IP does not change between runs.
3. Response time is acceptable.
4. X search works through the proxy on a real account.

## Recommendation (our reading, confidence about 5 of 10)

Try Evomi Private (about $2.50 per IP, about $10 for 4 accounts) or Webshare Dedicated if its
price is near $2.10, for one month, and compare 403 and lock counts per account.
