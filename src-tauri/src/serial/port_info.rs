use crate::error::SerialError;
use crate::state::PortInfo;

/// 获取系统可用串口列表
pub fn get_available_ports() -> Result<Vec<PortInfo>, SerialError> {
    // Windows 下 serialport 会合并两类来源：
    // 1. SetupAPI 枚举到的 Ports 类在线设备（能拿到 USB VID/PID）
    // 2. 注册表 SERIALCOMM 中有、但 1 里没有的 COM 口（类型为 Unknown）
    // 很多 USB 虚拟串口（CDC/厂商私有驱动/Modem 类）只出现在 2 中，
    // 因此不能按 Unknown 过滤，而是逐个确认设备名是否真实存在。
    let ports = serialport::available_ports()
        .map_err(|e| SerialError::Internal(format!("Failed to enumerate serial ports: {}", e)))?;

    let mut result = Vec::new();

    for port in ports {
        let port_name = port.port_name.clone();

        // Windows：过滤已失效的残留条目（不打开串口，被占用的端口也会保留）
        #[cfg(windows)]
        if !is_port_exists_windows(&port_name) {
            continue;
        }

        #[cfg(windows)]
        let friendly_name = get_friendly_name_windows(&port_name);

        #[cfg(not(windows))]
        let friendly_name = None;

        let (vid, pid) = match &port.port_type {
            serialport::SerialPortType::UsbPort(info) => (Some(info.vid), Some(info.pid)),
            _ => (None, None),
        };

        result.push(PortInfo {
            port_name,
            friendly_name,
            vid,
            pid,
        });
    }

    Ok(result)
}

#[cfg(windows)]
fn get_friendly_name_windows(port_name: &str) -> Option<String> {
    use winreg::enums::*;
    use winreg::RegKey;

    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);

    // 1. 从 SERIALCOMM 获取设备路径
    let device_map = hklm
        .open_subkey(r"HARDWARE\DEVICEMAP\SERIALCOMM")
        .ok()?;

    let mut device_path: Option<String> = None;
    for (name, value) in device_map.enum_values().flatten() {
        if value.to_string() == port_name {
            device_path = Some(name);
            break;
        }
    }

    let device_path = device_path?;

    // 2. 在 Enum 下按 Device Parameters\PortName 查找对应实例，读取 FriendlyName
    let enum_key = hklm
        .open_subkey(r"SYSTEM\CurrentControlSet\Enum")
        .ok()?;

    // 动态枚举所有总线类型（USB / FTDIBUS / com0com / PCI 等），不硬编码
    for bus_type in enum_key.enum_keys().flatten() {
        let Ok(bus_key) = enum_key.open_subkey(&bus_type) else { continue };
        for device_id in bus_key.enum_keys().flatten() {
            let Ok(device_key) = bus_key.open_subkey(&device_id) else { continue };
            for instance in device_key.enum_keys().flatten() {
                let Ok(instance_key) = device_key.open_subkey(&instance) else { continue };
                let Ok(params) = instance_key.open_subkey("Device Parameters") else { continue };
                let Ok(pn) = params.get_value::<String, _>("PortName") else { continue };
                if pn != port_name {
                    continue;
                }
                if let Ok(friendly) = instance_key.get_value::<String, _>("FriendlyName") {
                    // FriendlyName 格式：XR21V1412 USB UART ChA (COM13)
                    let device_desc = match friendly.rfind(" (COM") {
                        Some(idx) => friendly[..idx].trim(),
                        None => friendly.trim(),
                    };
                    // 重新格式化为：COM13 (设备描述)
                    return Some(format!("{} ({})", port_name, device_desc));
                }
            }
        }
    }

    // 3. 回退：找不到 FriendlyName 时用设备路径最后一段
    Some(format!("{} ({})", port_name, device_path.split('\\').last()?))
}

/// 通过 QueryDosDeviceW 检查 COM 设备名是否存在。
/// 不打开串口：不会触发 DTR/RTS 变化（避免 Arduino 等设备复位），
/// 端口被其他程序占用时同样返回 true。
#[cfg(windows)]
fn is_port_exists_windows(port_name: &str) -> bool {
    use windows::core::HSTRING;
    use windows::Win32::Storage::FileSystem::QueryDosDeviceW;

    let mut buf = [0u16; 4096];
    let n = unsafe { QueryDosDeviceW(&HSTRING::from(port_name), Some(&mut buf)) };
    n != 0
}
