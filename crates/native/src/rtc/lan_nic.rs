//! Physical network interface verification for the high-bandwidth LAN gate.
//!
//! Overlay VPNs and virtual L2/L3 mesh networks (ZeroTier, Tailscale, WireGuard,
//! OpenVPN, EasyTier, Hamachi, Clash/Mihomo TUN, etc.) frequently assign private
//! RFC 1918 / ULA IP addresses and can have low RTT to nearby peers. Inspecting
//! the local OS network interface bound to the active ICE `local_address`
//! restricts automatic PyroWave selection to physical Ethernet / Wi-Fi NICs
//! (or loopback for local tests), and rejects software/virtual/tunnel adapters
//! and sub-200 Mbps physical links on both endpoints independently.

use std::net::IpAddr;

/// Hardware/driver metadata extracted for a local network interface.
#[derive(Debug, Clone)]
pub(crate) struct LocalNicInfo {
    /// OS interface name (`eth0`, `en0`, `zt...`, `wlan0`, adapter alias, etc.).
    pub name: String,
    /// Human-readable driver/adapter description when available (e.g. Windows).
    pub description: String,
    /// True if the interface is the OS loopback interface.
    pub is_loopback: bool,
    /// True if the interface is point-to-point (`IFF_POINTOPOINT`, typical of TUN/VPN).
    pub is_point_to_point: bool,
    /// True if the OS reports a real hardware Ethernet / Wi-Fi NIC backing this interface.
    pub is_physical_hardware: bool,
    /// Negotiated link speed in bits/sec when reported by the OS (`None` if unknown).
    pub link_speed_bps: Option<u64>,
}

/// Interface name prefixes belonging to virtual, tunnel, VPN, container, or
/// cellular interfaces that must never be treated as high-bandwidth physical LAN.
const VIRTUAL_IFACE_PREFIXES: &[&str] = &[
    "zt",
    "tailscale",
    "ts",
    "wg",
    "wireguard",
    "tun",
    "tap",
    "utun",
    "feth",
    "ppp",
    "ipsec",
    "gif",
    "stf",
    "ham",
    "easytier",
    "nebula",
    "cscotun",
    "gpd",
    "nordlynx",
    "mullvad",
    "proton",
    "warp",
    "clash",
    "mihomo",
    "singbox",
    "veth",
    "docker",
    "virbr",
    "br-",
    "cni",
    "flannel",
    "calico",
    "kube",
    "podman",
    "rmnet",
    "ccmni",
    "pdp_ip",
    "awdl",
    "llw",
    "anpi",
    "vmnet",
    "vboxnet",
];

/// Case-insensitive substrings in interface names or driver descriptions that
/// identify overlay VPNs, virtual TAP/TUN drivers, or virtual hypervisor switches.
const VIRTUAL_DESC_SUBSTRINGS: &[&str] = &[
    "zerotier",
    "tailscale",
    "wireguard",
    "wintun",
    "tap-windows",
    "tap-win",
    "openvpn",
    "easytier",
    "hamachi",
    "radmin vpn",
    "nebula",
    "cloudflare warp",
    "clash",
    "mihomo",
    "sing-box",
    "singbox",
    "anyconnect",
    "fortinet",
    "globalprotect",
    "pulse secure",
    "nordlynx",
    "mullvad",
    "protonvpn",
    "softether",
    "virtualbox host-only",
    "vmware virtual ethernet",
    "hyper-v virtual ethernet",
    "vethernet",
    "wsl",
    "loopback adapter",
    "pseudo-interface",
    "teredo",
    "isatap",
    "6to4",
    "virtual port",
    "virtual adapter",
    "vpn",
];

/// Return true if `name` or `description` matches a known virtual/overlay/VPN interface.
#[must_use]
pub(crate) fn is_virtual_or_vpn_name(name: &str, description: &str) -> bool {
    let lower_name = name.trim().to_ascii_lowercase();
    if VIRTUAL_IFACE_PREFIXES
        .iter()
        .any(|prefix| lower_name.starts_with(prefix))
    {
        return true;
    }
    let lower_desc = description.trim().to_ascii_lowercase();
    VIRTUAL_DESC_SUBSTRINGS
        .iter()
        .any(|needle| lower_name.contains(needle) || lower_desc.contains(needle))
}

/// Evaluate whether an inspected local interface qualifies as a high-bandwidth
/// physical LAN interface (or loopback for local same-host connections).
#[must_use]
pub(crate) fn is_nic_eligible_for_pyrowave(nic: &LocalNicInfo, min_bandwidth_bps: u64) -> bool {
    if nic.is_loopback {
        return true;
    }
    if nic.is_point_to_point {
        return false;
    }
    if is_virtual_or_vpn_name(&nic.name, &nic.description) {
        return false;
    }
    if !nic.is_physical_hardware {
        return false;
    }
    if let Some(speed) = nic.link_speed_bps
        && speed > 0
        && speed < min_bandwidth_bps
    {
        return false;
    }
    true
}

/// Verify that `local_ip` belongs to a real, non-virtual physical Ethernet / Wi-Fi
/// interface on this host (or loopback) with sufficient negotiated link speed.
///
/// Fails closed (`false`) if the interface cannot be matched or is a virtual/VPN
/// interface such as ZeroTier, Tailscale, WireGuard, OpenVPN, or TUN/TAP.
#[must_use]
pub(crate) fn is_local_ip_physical_lan(local_ip: IpAddr, min_bandwidth_bps: u64) -> bool {
    if local_ip.is_loopback() {
        return true;
    }
    let Some(nic) = lookup_local_nic(local_ip) else {
        tracing::debug!(%local_ip, "local ICE IP did not match any known local NIC");
        return false;
    };
    let eligible = is_nic_eligible_for_pyrowave(&nic, min_bandwidth_bps);
    if !eligible {
        tracing::debug!(
            %local_ip,
            iface = %nic.name,
            desc = %nic.description,
            physical = nic.is_physical_hardware,
            p2p = nic.is_point_to_point,
            link_speed_bps = ?nic.link_speed_bps,
            "rejecting non-physical or low-speed interface for PyroWave"
        );
    }
    eligible
}

#[cfg(target_os = "windows")]
#[allow(unsafe_code)]
fn lookup_local_nic(target_ip: IpAddr) -> Option<LocalNicInfo> {
    use std::net::{Ipv4Addr, Ipv6Addr};
    use windows::Win32::Foundation::{ERROR_BUFFER_OVERFLOW, NO_ERROR};
    use windows::Win32::NetworkManagement::IpHelper::{
        GAA_FLAG_INCLUDE_PREFIX, GetAdaptersAddresses, GetIfEntry2, IF_TYPE_ETHERNET_CSMACD,
        IF_TYPE_IEEE80211, IF_TYPE_SOFTWARE_LOOPBACK, IP_ADAPTER_ADDRESSES_LH, MIB_IF_ROW2,
    };
    use windows::Win32::NetworkManagement::Ndis::{
        NdisPhysicalMedium802_3, NdisPhysicalMediumNative802_11, NdisPhysicalMediumWirelessLan,
        TUNNEL_TYPE_NONE,
    };
    use windows::Win32::Networking::WinSock::{
        AF_INET, AF_INET6, AF_UNSPEC, SOCKADDR_IN, SOCKADDR_IN6,
    };

    let mut buf_len: u32 = 32 * 1024;
    let mut buf: Vec<u8> = vec![0u8; buf_len as usize];
    for _ in 0..4 {
        // SAFETY: `buf` has capacity `buf_len` bytes for `GetAdaptersAddresses` output.
        let status = unsafe {
            GetAdaptersAddresses(
                u32::from(AF_UNSPEC.0),
                GAA_FLAG_INCLUDE_PREFIX,
                None,
                Some(buf.as_mut_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>()),
                &mut buf_len,
            )
        };
        if status == NO_ERROR.0 {
            break;
        }
        if status == ERROR_BUFFER_OVERFLOW.0 {
            buf.resize(buf_len as usize, 0);
            continue;
        }
        return None;
    }

    let mut cur = buf.as_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>();
    while !cur.is_null() {
        // SAFETY: `cur` walks the valid linked list populated inside `buf`.
        let adapter = unsafe { &*cur };
        let mut unicast = adapter.FirstUnicastAddress;
        let mut matched = false;
        while !unicast.is_null() {
            // SAFETY: `unicast` walks the adapter's unicast address list inside `buf`.
            let ua = unsafe { &*unicast };
            let sa = ua.Address.lpSockaddr;
            if !sa.is_null() {
                // SAFETY: `sa` points to a valid `SOCKADDR` of family `sa_family`.
                let family = unsafe { (*sa).sa_family };
                let ip = if family == AF_INET {
                    // SAFETY: `AF_INET` guarantees `SOCKADDR_IN` layout.
                    let sin = unsafe { &*(sa.cast::<SOCKADDR_IN>()) };
                    // SAFETY: reading the 4-byte IPv4 union field.
                    let bytes = unsafe { sin.sin_addr.S_un.S_un_b };
                    Some(IpAddr::V4(Ipv4Addr::new(
                        bytes.s_b1, bytes.s_b2, bytes.s_b3, bytes.s_b4,
                    )))
                } else if family == AF_INET6 {
                    // SAFETY: `AF_INET6` guarantees `SOCKADDR_IN6` layout.
                    let sin6 = unsafe { &*(sa.cast::<SOCKADDR_IN6>()) };
                    // SAFETY: reading the 16-byte IPv6 union field.
                    let octets = unsafe { sin6.sin6_addr.u.Byte };
                    Some(IpAddr::V6(Ipv6Addr::from(octets)))
                } else {
                    None
                };
                if ip == Some(target_ip) {
                    matched = true;
                    break;
                }
            }
            unicast = ua.Next;
        }

        if matched {
            // SAFETY: `FriendlyName` and `Description` are null-terminated UTF-16 strings in `buf`.
            let name = unsafe { adapter.FriendlyName.to_string() }.unwrap_or_default();
            let description = unsafe { adapter.Description.to_string() }.unwrap_or_default();
            let is_loopback = adapter.IfType == IF_TYPE_SOFTWARE_LOOPBACK;

            let mut row = MIB_IF_ROW2 {
                InterfaceLuid: adapter.Luid,
                ..Default::default()
            };
            // SAFETY: `row.InterfaceLuid` is populated; `GetIfEntry2` fills the rest.
            let got_row = unsafe { GetIfEntry2(&mut row) } == NO_ERROR;

            let is_physical_hardware = if is_loopback {
                false
            } else if got_row {
                // In Windows SDK netioapi.h, MIB_IF_ROW2.InterfaceAndOperStatusFlags:
                // bit 0 = HardwareInterface, bit 2 = ConnectorPresent.
                // ZeroTier Virtual Port, TAP-Windows, Wintun, WireGuard, Tailscale
                // report HardwareInterface=0 and/or ConnectorPresent=0 and
                // PhysicalMediumType=NdisPhysicalMediumUnspecified.
                let flags = row.InterfaceAndOperStatusFlags._bitfield;
                let hardware_iface = (flags & 0x01) != 0;
                let connector_present = (flags & 0x04) != 0;
                let allowed_type =
                    row.Type == IF_TYPE_ETHERNET_CSMACD || row.Type == IF_TYPE_IEEE80211;
                let allowed_medium = row.PhysicalMediumType == NdisPhysicalMedium802_3
                    || row.PhysicalMediumType == NdisPhysicalMediumNative802_11
                    || row.PhysicalMediumType == NdisPhysicalMediumWirelessLan;
                hardware_iface
                    && connector_present
                    && allowed_type
                    && allowed_medium
                    && row.TunnelType == TUNNEL_TYPE_NONE
            } else {
                false
            };

            let tx = if got_row {
                row.TransmitLinkSpeed
            } else {
                adapter.TransmitLinkSpeed
            };
            let rx = if got_row {
                row.ReceiveLinkSpeed
            } else {
                adapter.ReceiveLinkSpeed
            };
            let link_speed_bps = match (tx, rx) {
                (t, r) if t > 0 && t < u64::MAX && r > 0 && r < u64::MAX => Some(t.min(r)),
                (t, _) if t > 0 && t < u64::MAX => Some(t),
                (_, r) if r > 0 && r < u64::MAX => Some(r),
                _ => None,
            };

            return Some(LocalNicInfo {
                name,
                description,
                is_loopback,
                is_point_to_point: false,
                is_physical_hardware,
                link_speed_bps,
            });
        }

        cur = adapter.Next;
    }
    None
}

#[cfg(unix)]
fn lookup_local_nic(target_ip: IpAddr) -> Option<LocalNicInfo> {
    use nix::ifaddrs::getifaddrs;
    use nix::net::if_::InterfaceFlags;

    let addrs = getifaddrs().ok()?;
    for ifaddr in addrs {
        let Some(storage) = ifaddr.address else {
            continue;
        };
        let ip = if let Some(v4) = storage.as_sockaddr_in() {
            IpAddr::V4(v4.ip())
        } else if let Some(v6) = storage.as_sockaddr_in6() {
            IpAddr::V6(v6.ip())
        } else {
            continue;
        };
        if ip != target_ip {
            continue;
        }

        let name = ifaddr.interface_name;
        let is_loopback = ifaddr.flags.contains(InterfaceFlags::IFF_LOOPBACK);
        let is_point_to_point = ifaddr.flags.contains(InterfaceFlags::IFF_POINTOPOINT);

        #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
        let (is_physical_hardware, link_speed_bps) = linux_inspect_sysfs(&name);

        #[cfg(target_os = "macos")]
        let (is_physical_hardware, link_speed_bps) = (is_bsd_physical_lan_name(&name), None);

        #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
        let (is_physical_hardware, link_speed_bps) = (is_mobile_physical_lan_name(&name), None);

        #[cfg(not(any(
            target_os = "linux",
            target_os = "macos",
            target_os = "android",
            target_os = "ios"
        )))]
        let (is_physical_hardware, link_speed_bps) = (false, None);

        return Some(LocalNicInfo {
            name,
            description: String::new(),
            is_loopback,
            is_point_to_point,
            is_physical_hardware,
            link_speed_bps,
        });
    }
    None
}

#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
fn linux_inspect_sysfs(iface: &str) -> (bool, Option<u64>) {
    use std::path::Path;

    let base = Path::new("/sys/class/net").join(iface);

    // Require Ethernet framing (ARPHRD_ETHER = 1); rejects TUN/WireGuard/PPP/IPsec.
    let arp_type = std::fs::read_to_string(base.join("type"))
        .ok()
        .and_then(|s| s.trim().parse::<u32>().ok());
    if arp_type != Some(1) {
        return (false, None);
    }

    // Real PCI/USB/SDIO/virtio NICs expose `/sys/class/net/<iface>/device`.
    // Virtual TAP interfaces like ZeroTier (`zt*`) live under
    // `/sys/devices/virtual/net/` and have no `device` symlink.
    let mut is_physical = base.join("device").exists();

    // Also allow Linux bridges/bonds backed exclusively by physical NICs (e.g. br0).
    if !is_physical {
        let brif = base.join("brif");
        if let Ok(entries) = std::fs::read_dir(&brif) {
            let mut has_physical_member = false;
            let mut has_virtual_vpn_member = false;
            for entry in entries.flatten() {
                let member = entry.file_name().to_string_lossy().into_owned();
                if is_virtual_or_vpn_name(&member, "") {
                    has_virtual_vpn_member = true;
                    break;
                }
                if Path::new("/sys/class/net")
                    .join(&member)
                    .join("device")
                    .exists()
                {
                    has_physical_member = true;
                }
            }
            is_physical = has_physical_member && !has_virtual_vpn_member;
        }
    }

    // `/sys/class/net/<iface>/speed` reports Mbps (or -1 / EINVAL when unavailable).
    let link_speed_bps = std::fs::read_to_string(base.join("speed"))
        .ok()
        .and_then(|s| s.trim().parse::<i64>().ok())
        .filter(|&mbps| mbps > 0)
        .map(|mbps| (mbps as u64).saturating_mul(1_000_000));

    (is_physical, link_speed_bps)
}

#[cfg(any(target_os = "macos", test))]
fn is_bsd_physical_lan_name(name: &str) -> bool {
    // On macOS, hardware Ethernet and Wi-Fi interfaces are `en<digits>` (`en0`, `en1`, ...).
    // ZeroTier uses `feth*` or `utun*`; Tailscale/WireGuard/OpenVPN/Clash use `utun*`/`tap*`.
    name.strip_prefix("en")
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()))
}

#[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos", test))]
fn is_mobile_physical_lan_name(name: &str) -> bool {
    for prefix in ["wlan", "eth", "en"] {
        if let Some(rest) = name.strip_prefix(prefix)
            && !rest.is_empty()
            && rest.bytes().all(|b| b.is_ascii_digit())
        {
            return true;
        }
    }
    false
}

#[cfg(not(any(target_os = "windows", unix)))]
fn lookup_local_nic(_target_ip: IpAddr) -> Option<LocalNicInfo> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rtc::congestion::PYROWAVE_MIN_BANDWIDTH_BPS;

    const MIN_BW: u64 = PYROWAVE_MIN_BANDWIDTH_BPS as u64;

    #[test]
    fn rejects_zerotier_and_overlay_vpn_interfaces() {
        let virtual_cases = [
            // Linux ZeroTier TAP
            LocalNicInfo {
                name: "zt3j5x8k2q".into(),
                description: String::new(),
                is_loopback: false,
                is_point_to_point: false,
                is_physical_hardware: false,
                link_speed_bps: Some(1_000_000_000),
            },
            // Windows ZeroTier Virtual Port (even if IfType mimics Ethernet)
            LocalNicInfo {
                name: "ZeroTier One [8056c2e21c000001]".into(),
                description: "ZeroTier Virtual Port".into(),
                is_loopback: false,
                is_point_to_point: false,
                is_physical_hardware: false,
                link_speed_bps: Some(1_000_000_000),
            },
            // Even a spoofed hardware flag is rejected by description/name
            LocalNicInfo {
                name: "Ethernet 4".into(),
                description: "ZeroTier Virtual Port".into(),
                is_loopback: false,
                is_point_to_point: false,
                is_physical_hardware: true,
                link_speed_bps: Some(1_000_000_000),
            },
            // Tailscale / WireGuard / OpenVPN / EasyTier / Clash TUN
            LocalNicInfo {
                name: "tailscale0".into(),
                description: "Tailscale Tunnel".into(),
                is_loopback: false,
                is_point_to_point: true,
                is_physical_hardware: false,
                link_speed_bps: None,
            },
            LocalNicInfo {
                name: "utun4".into(),
                description: String::new(),
                is_loopback: false,
                is_point_to_point: true,
                is_physical_hardware: false,
                link_speed_bps: None,
            },
            LocalNicInfo {
                name: "wg0".into(),
                description: "WireGuard Tunnel".into(),
                is_loopback: false,
                is_point_to_point: true,
                is_physical_hardware: false,
                link_speed_bps: None,
            },
            LocalNicInfo {
                name: "feth1024".into(),
                description: String::new(),
                is_loopback: false,
                is_point_to_point: false,
                is_physical_hardware: false,
                link_speed_bps: None,
            },
            LocalNicInfo {
                name: "Ethernet 5".into(),
                description: "Wintun Userspace Tunnel".into(),
                is_loopback: false,
                is_point_to_point: false,
                is_physical_hardware: false,
                link_speed_bps: None,
            },
            LocalNicInfo {
                name: "easytier0".into(),
                description: String::new(),
                is_loopback: false,
                is_point_to_point: true,
                is_physical_hardware: false,
                link_speed_bps: None,
            },
            // Physical 100 Mbps Fast Ethernet (too slow for PyroWave)
            LocalNicInfo {
                name: "eth0".into(),
                description: "Intel(R) I225-V".into(),
                is_loopback: false,
                is_point_to_point: false,
                is_physical_hardware: true,
                link_speed_bps: Some(100_000_000),
            },
            // Unknown software adapter without hardware flag
            LocalNicInfo {
                name: "custom0".into(),
                description: "Generic Custom Adapter".into(),
                is_loopback: false,
                is_point_to_point: false,
                is_physical_hardware: false,
                link_speed_bps: Some(10_000_000_000),
            },
        ];

        for nic in &virtual_cases {
            assert!(
                !is_nic_eligible_for_pyrowave(nic, MIN_BW),
                "expected interface to be rejected: {nic:?}"
            );
        }
    }

    #[test]
    fn accepts_real_gigabit_physical_nics_and_loopback() {
        let physical_cases = [
            LocalNicInfo {
                name: "Ethernet".into(),
                description: "Realtek Gaming 2.5GbE Family Controller".into(),
                is_loopback: false,
                is_point_to_point: false,
                is_physical_hardware: true,
                link_speed_bps: Some(2_500_000_000),
            },
            LocalNicInfo {
                name: "Wi-Fi".into(),
                description: "Intel(R) Wi-Fi 6E AX211 160MHz".into(),
                is_loopback: false,
                is_point_to_point: false,
                is_physical_hardware: true,
                link_speed_bps: Some(1_200_000_000),
            },
            LocalNicInfo {
                name: "en0".into(),
                description: String::new(),
                is_loopback: false,
                is_point_to_point: false,
                is_physical_hardware: true,
                link_speed_bps: None,
            },
            LocalNicInfo {
                name: "lo".into(),
                description: "Software Loopback Interface 1".into(),
                is_loopback: true,
                is_point_to_point: false,
                is_physical_hardware: false,
                link_speed_bps: None,
            },
        ];

        for nic in &physical_cases {
            assert!(
                is_nic_eligible_for_pyrowave(nic, MIN_BW),
                "expected interface to be accepted: {nic:?}"
            );
        }
    }

    #[test]
    fn bsd_and_mobile_physical_name_rules_filter_virtual_interfaces() {
        assert!(is_bsd_physical_lan_name("en0"));
        assert!(is_bsd_physical_lan_name("en12"));
        assert!(!is_bsd_physical_lan_name("utun0"));
        assert!(!is_bsd_physical_lan_name("feth0"));
        assert!(!is_bsd_physical_lan_name("zt12345"));
        assert!(!is_bsd_physical_lan_name("awdl0"));

        assert!(is_mobile_physical_lan_name("wlan0"));
        assert!(is_mobile_physical_lan_name("eth0"));
        assert!(is_mobile_physical_lan_name("en0"));
        assert!(!is_mobile_physical_lan_name("tun0"));
        assert!(!is_mobile_physical_lan_name("utun3"));
        assert!(!is_mobile_physical_lan_name("rmnet_data0"));
    }
}
