import os from 'node:os';

const VIRTUAL_NAME_RE =
  /(tun|tap|wintun|singbox|sing-box|clash|mihomo|meta|v2ray|xray|wireguard|wg\d*|tailscale|zerotier|vethernet|vmware|vmnet|virtualbox|vbox|wsl|hyper-v|docker|loopback|npcap|hamachi|nordlynx|proton|mullvad|openvpn)/i;

const WIFI_NAME_RE = /(wi-?fi|wlan|wireless|无线)/i;
const ETHERNET_NAME_RE = /(ethernet|eth\d*|以太网|本地连接)/i;

function isRfc1918(ip) {
  if (ip.startsWith('192.168.')) return true;
  if (ip.startsWith('10.')) return true;
  if (ip.startsWith('172.')) {
    const second = Number(ip.split('.')[1]);
    return second >= 16 && second <= 31;
  }
  return false;
}

function isVirtualIp(ip) {
  if (ip.startsWith('198.18.') || ip.startsWith('198.19.')) return true;
  if (ip.startsWith('169.254.')) return true;
  if (ip.startsWith('100.')) {
    const second = Number(ip.split('.')[1]);
    return second >= 64 && second <= 127;
  }
  return false;
}

function scoreInterface(name, address, isVirtual) {
  if (isVirtual) return 10;
  const rfc1918 = isRfc1918(address);
  if (WIFI_NAME_RE.test(name) && rfc1918) return 100;
  if (ETHERNET_NAME_RE.test(name) && rfc1918) return 90;
  if (rfc1918) return 70;
  return 40;
}

/**
 * Pure offline network interface discovery.
 * Uses only os.networkInterfaces() and os.hostname() — zero sockets, DNS, or outbound calls.
 */
export function getNetworkInfo(port) {
  const raw = os.networkInterfaces();
  const hostname = os.hostname();
  const mdnsUrl = `http://${hostname}.local:${port}`;
  const candidates = [];

  for (const [name, addrs] of Object.entries(raw)) {
    if (!Array.isArray(addrs)) continue;
    for (const info of addrs) {
      if (!info || info.internal) continue;
      if (info.family !== 'IPv4' && info.family !== 4) continue;
      const address = info.address;
      if (!address || address === '127.0.0.1') continue;

      const isVirtual = VIRTUAL_NAME_RE.test(name) || isVirtualIp(address);
      const score = scoreInterface(name, address, isVirtual);
      candidates.push({
        name,
        address,
        url: `http://${address}:${port}`,
        isVirtual,
        score,
        recommended: false,
      });
    }
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.name.localeCompare(b.name);
  });

  if (candidates.length > 0 && !candidates[0].isVirtual) {
    candidates[0].recommended = true;
  } else if (candidates.length > 0) {
    candidates[0].recommended = true;
  }

  const interfaces = candidates.map(({ score: _score, ...item }) => {
    let tag = '';
    if (item.isVirtual) {
      tag = ' (虚拟/VPN)';
    } else if (item.recommended) {
      tag = ' (推荐)';
    }
    return {
      ...item,
      label: `${item.name}${tag} - ${item.address}`,
    };
  });

  const recommendedUrl = interfaces.length > 0 ? interfaces[0].url : mdnsUrl;

  return {
    port,
    hostname,
    mdnsUrl,
    recommendedUrl,
    interfaces,
  };
}

export function isLoopbackAddress(remoteAddress) {
  return (
    remoteAddress === '127.0.0.1' ||
    remoteAddress === '::1' ||
    remoteAddress === '::ffff:127.0.0.1'
  );
}

export function isAllowedQrUrl(url, netInfo) {
  if (typeof url !== 'string' || !url) return false;
  if (url === netInfo.mdnsUrl) return true;
  return netInfo.interfaces.some((item) => item.url === url);
}
