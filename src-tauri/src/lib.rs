use getrandom::fill as fill_random;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command},
    sync::Mutex,
};
use tauri::Manager;

#[cfg(windows)]
mod win_job {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;

    type Handle = *mut c_void;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(lp_job_attributes: *mut c_void, lp_name: *const u16) -> Handle;
        fn SetInformationJobObject(
            h_job: Handle,
            job_object_information_class: u32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> i32;
        fn AssignProcessToJobObject(h_job: Handle, h_process: Handle) -> i32;
        fn CloseHandle(h_object: Handle) -> i32;
    }

    pub struct KillOnCloseJob(Handle);

    // Win32 job handles are process-wide kernel handles and safe to send across threads.
    unsafe impl Send for KillOnCloseJob {}

    impl KillOnCloseJob {
        pub fn new() -> Option<Self> {
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
                if handle.is_null() {
                    return None;
                }
                let mut info = JobObjectExtendedLimitInformation::default();
                info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    handle,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    &info as *const _ as *const c_void,
                    std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
                );
                if ok == 0 {
                    CloseHandle(handle);
                    return None;
                }
                Some(Self(handle))
            }
        }

        pub fn assign(&self, child: &Child) -> bool {
            unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle() as Handle) != 0 }
        }
    }

    impl Drop for KillOnCloseJob {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CloseHandle(self.0);
                }
                self.0 = std::ptr::null_mut();
            }
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BackendInfo {
    base_url: String,
    nonce: String,
}

struct ManagedBackend {
    child: Child,
    info: BackendInfo,
    port: u16,
    terminated: bool,
    #[cfg(unix)]
    pgid: i32,
    #[cfg(windows)]
    _job: Option<win_job::KillOnCloseJob>,
}

impl ManagedBackend {
    fn request_graceful_shutdown(&self) {
        if let Ok(mut stream) = TcpStream::connect(("127.0.0.1", self.port)) {
            let _ = stream.set_write_timeout(Some(std::time::Duration::from_millis(300)));
            let _ = stream.set_read_timeout(Some(std::time::Duration::from_millis(300)));
            let request = format!(
                "POST /v1/internal/shutdown HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Manga-Translator-Nonce: {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                self.info.nonce
            );
            let _ = stream.write_all(request.as_bytes());
            let mut buf = [0_u8; 64];
            let _ = stream.read(&mut buf);
        }
    }

    fn wait_for_exit(&mut self, max_wait_ms: u64) -> bool {
        let mut waited = 0_u64;
        while waited < max_wait_ms {
            if self.child.try_wait().ok().flatten().is_some() {
                return true;
            }
            let step = 50_u64.min(max_wait_ms - waited);
            std::thread::sleep(std::time::Duration::from_millis(step));
            waited += step;
        }
        self.child.try_wait().ok().flatten().is_some()
    }

    fn terminate_group(&mut self) {
        if self.terminated {
            return;
        }
        self.terminated = true;
        if self.child.try_wait().ok().flatten().is_some() {
            return;
        }

        // Ask uvicorn/FastAPI for a graceful lifespan shutdown first so SQLite,
        // active jobs, and model wrappers unwind cleanly on Windows and Unix.
        self.request_graceful_shutdown();
        if self.wait_for_exit(1500) {
            return;
        }

        #[cfg(unix)]
        {
            if self.pgid > 0 {
                unsafe {
                    libc::kill(-self.pgid, libc::SIGTERM);
                }
                if !self.wait_for_exit(500) {
                    unsafe {
                        libc::kill(-self.pgid, libc::SIGKILL);
                    }
                }
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let _ = Command::new("taskkill")
                .creation_flags(CREATE_NO_WINDOW)
                .args(["/PID", &self.child.id().to_string(), "/T", "/F"])
                .status();
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for ManagedBackend {
    fn drop(&mut self) {
        self.terminate_group();
    }
}

struct BackendSlot {
    managed: bool,
    process: Option<ManagedBackend>,
}

struct BackendProcess {
    slot: Mutex<BackendSlot>,
    restart_lock: Mutex<()>,
}

impl BackendProcess {
    fn take_for_shutdown(&self) -> Option<ManagedBackend> {
        let mut guard = self.slot.lock().ok()?;
        guard.managed = false;
        guard.process.take()
    }

    fn new() -> Self {
        Self {
            slot: Mutex::new(BackendSlot {
                managed: false,
                process: None,
            }),
            restart_lock: Mutex::new(()),
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct CredentialHandle {
    handle: String,
}

const KEY_SERVICE: &str = "com.mangatranslate.desktop.api-key";

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct KeyProfile {
    id: String,
    provider: String,
    label: String,
    created_at: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiskKeyProfile {
    id: String,
    provider: String,
    label: String,
    created_at: u64,
    secret: Option<String>,
}

impl From<&DiskKeyProfile> for KeyProfile {
    fn from(profile: &DiskKeyProfile) -> Self {
        Self {
            id: profile.id.clone(),
            provider: profile.provider.clone(),
            label: profile.label.clone(),
            created_at: profile.created_at,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveKeyProfile {
    id: Option<String>,
    provider: String,
    label: String,
    secret: Option<String>,
}

fn profiles_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    Ok(dir.join("credentials.json"))
}

fn keyring_entry(id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEY_SERVICE, id).map_err(|error| error.to_string())
}

fn load_profiles(app: &tauri::AppHandle) -> Result<Vec<KeyProfile>, String> {
    let path = profiles_path(app)?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let disk: Vec<DiskKeyProfile> =
        serde_json::from_slice(&fs::read(path).map_err(|error| error.to_string())?)
            .map_err(|error| error.to_string())?;
    let mut migrated = false;
    let profiles: Vec<KeyProfile> = disk
        .iter()
        .map(|item| {
            if let Some(secret) = item.secret.as_ref().filter(|value| !value.is_empty()) {
                keyring_entry(&item.id)?
                    .set_password(secret)
                    .map_err(|error| error.to_string())?;
                migrated = true;
            }
            Ok(KeyProfile::from(item))
        })
        .collect::<Result<_, String>>()?;
    if migrated {
        write_profiles(app, &profiles)?;
    }
    Ok(profiles)
}

fn write_profiles(app: &tauri::AppHandle, profiles: &[KeyProfile]) -> Result<(), String> {
    let path = profiles_path(app)?;
    fs::write(
        &path,
        serde_json::to_vec_pretty(profiles).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn local_engine_client() -> Result<reqwest::Client, String> {
    // The engine is always bound to 127.0.0.1. Desktop proxy discovery can
    // still route loopback HTTP through a PAC/system proxy, which responds
    // with 502 instead of reaching the local Python process.
    reqwest::Client::builder()
        .no_proxy()
        .build()
        .map_err(|error| format!("无法创建本地引擎 HTTP 客户端: {error}"))
}

#[tauri::command]
fn list_key_profiles(app: tauri::AppHandle, provider: String) -> Result<Vec<KeyProfile>, String> {
    Ok(load_profiles(&app)?
        .into_iter()
        .filter(|profile| profile.provider == provider)
        .collect())
}

#[tauri::command]
fn save_key_profile(app: tauri::AppHandle, input: SaveKeyProfile) -> Result<KeyProfile, String> {
    let provider = input.provider.trim().to_lowercase();
    if !matches!(provider.as_str(), "gemini" | "deepseek" | "custom_openai") {
        return Err("不支持的 Key 供应商".to_string());
    }
    let label = input.label.trim();
    if label.is_empty() {
        return Err("请为 Key 起一个名称".to_string());
    }
    let mut profiles = load_profiles(&app)?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_millis() as u64;
    let profile = if let Some(id) = input.id {
        let existing = profiles
            .iter_mut()
            .find(|profile| profile.id == id)
            .ok_or("找不到要编辑的 Key")?;
        if existing.provider != provider {
            return Err("不能改变已保存 Key 的供应商".to_string());
        }
        existing.label = label.to_string();
        if let Some(secret) = input.secret.filter(|value| !value.trim().is_empty()) {
            keyring_entry(&existing.id)?
                .set_password(&secret)
                .map_err(|error| error.to_string())?;
        }
        existing.clone()
    } else {
        let secret = input
            .secret
            .filter(|value| !value.trim().is_empty())
            .ok_or("请输入 API Key")?;
        let profile = KeyProfile {
            id: format!("{provider}-{now}"),
            provider,
            label: label.to_string(),
            created_at: now,
        };
        keyring_entry(&profile.id)?
            .set_password(&secret)
            .map_err(|error| error.to_string())?;
        profiles.push(profile.clone());
        profile
    };
    write_profiles(&app, &profiles)?;
    Ok(profile)
}

#[tauri::command]
fn read_key_secret(app: &tauri::AppHandle, id: &str) -> Result<String, String> {
    if !load_profiles(app)?.iter().any(|profile| profile.id == id) {
        return Err("找不到要读取的 Key 记录".to_string());
    }
    match keyring_entry(id)?.get_password() {
        Ok(secret) => Ok(secret),
        Err(keyring::Error::NoEntry) => {
            Err("系统钥匙串中未找到此密钥明文（可能是此前版本未开启原生钥匙串权限所致，请点击右侧编辑图标重新输入并保存）".to_string())
        }
        Err(error) => Err(format!("从系统钥匙串读取密钥失败: {error}")),
    }
}

#[tauri::command]
async fn activate_key_profile(
    app: tauri::AppHandle,
    state: tauri::State<'_, BackendProcess>,
    id: String,
) -> Result<String, String> {
    let profile = load_profiles(&app)?
        .into_iter()
        .find(|profile| profile.id == id)
        .ok_or("找不到要启用的 Key 记录")?;
    let secret = read_key_secret(&app, &id)?;
    let info = state
        .slot
        .lock()
        .map_err(|_| "本地引擎状态锁已损坏")?
        .process
        .as_ref()
        .map(|backend| backend.info.clone())
        .ok_or("本地引擎尚未启动")?;
    let response = local_engine_client()?
        .put(format!("{}/v1/internal/credentials", info.base_url))
        .header("X-Manga-Translator-Nonce", info.nonce)
        .json(&serde_json::json!({"provider": profile.provider, "secret": secret}))
        .send()
        .await
        .map_err(|error| format!("无法向本地引擎挂载凭据: {error}"))?;
    if !response.status().is_success() {
        return Err(format!("本地引擎拒绝凭据挂载 (HTTP {})", response.status()));
    }
    let payload = response
        .json::<CredentialHandle>()
        .await
        .map_err(|error| format!("无法解析凭据句柄: {error}"))?;
    Ok(payload.handle)
}

#[tauri::command]
async fn test_saved_credential(
    app: tauri::AppHandle,
    id: String,
) -> Result<CredentialTestResult, String> {
    let profile = load_profiles(&app)?
        .into_iter()
        .find(|profile| profile.id == id)
        .ok_or("找不到要测试的 Key 记录")?;
    let secret = read_key_secret(&app, &id)?;
    test_api_credential(profile.provider, secret).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CredentialTestResult {
    ok: bool,
    message: String,
}

fn gemini_models_request(client: &reqwest::Client, secret: &str) -> reqwest::RequestBuilder {
    // Keep the credential out of the URL. Besides avoiding accidental logging
    // by proxies, this is the header-based authentication Gemini supports.
    client
        .get("https://generativelanguage.googleapis.com/v1beta/models")
        .header("x-goog-api-key", secret)
}

#[tauri::command]
async fn test_api_credential(
    provider: String,
    secret: String,
) -> Result<CredentialTestResult, String> {
    let provider = provider.trim().to_lowercase();
    let secret = secret.trim();
    if secret.is_empty() {
        return Ok(CredentialTestResult {
            ok: false,
            message: "API Key 为空，无法测试连通性".to_string(),
        });
    }

    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(12))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return Ok(CredentialTestResult {
                ok: false,
                message: format!("无法创建 HTTP 客户端: {e}"),
            })
        }
    };

    match provider.as_str() {
        "gemini" => {
            let res = match gemini_models_request(&client, secret).send().await {
                Ok(r) => r,
                Err(e) => {
                    let mut msg = format!("网络连接失败: {e}");
                    if e.is_connect() || e.is_timeout() {
                        msg.push_str("（无法连接 Google 服务，请检查本地网络或科学代理）");
                    }
                    return Ok(CredentialTestResult {
                        ok: false,
                        message: msg,
                    });
                }
            };

            let status = res.status();
            if status.is_success() {
                Ok(CredentialTestResult {
                    ok: true,
                    message: "Google Gemini 连通性测试成功 (API Key 有效)".to_string(),
                })
            } else {
                let body = res.text().await.unwrap_or_default();
                let detail = if let Ok(v) = serde_json::from_str::<serde_json::Value>(&body) {
                    v["error"]["message"].as_str().unwrap_or(&body).to_string()
                } else {
                    body
                };
                let clean_detail = if detail.trim().is_empty() {
                    status.to_string()
                } else {
                    detail.chars().take(150).collect::<String>()
                };
                Ok(CredentialTestResult {
                    ok: false,
                    message: format!(
                        "Gemini 验证失败 (HTTP {}): {}",
                        status.as_u16(),
                        clean_detail
                    ),
                })
            }
        }
        "deepseek" => {
            let url = "https://api.deepseek.com/models";
            let res = match client
                .get(url)
                .header("Authorization", format!("Bearer {secret}"))
                .send()
                .await
            {
                Ok(r) => r,
                Err(e) => {
                    return Ok(CredentialTestResult {
                        ok: false,
                        message: format!("网络连接失败: {e}"),
                    });
                }
            };

            let status = res.status();
            if status.is_success() {
                Ok(CredentialTestResult {
                    ok: true,
                    message: "DeepSeek 连通性测试成功 (API Key 有效)".to_string(),
                })
            } else {
                let body = res.text().await.unwrap_or_default();
                let detail = if let Ok(v) = serde_json::from_str::<serde_json::Value>(&body) {
                    v["error"]["message"].as_str().unwrap_or(&body).to_string()
                } else {
                    body
                };
                let hint = match status.as_u16() {
                    401 => " (API Key 无效或未激活)",
                    402 => " (账户余额不足 Insufficient Balance)",
                    429 => " (请求配额或频率超限)",
                    _ => "",
                };
                Ok(CredentialTestResult {
                    ok: false,
                    message: format!(
                        "DeepSeek 验证失败 (HTTP {}{}): {}",
                        status.as_u16(),
                        hint,
                        detail.trim()
                    ),
                })
            }
        }
        "custom_openai" => Ok(CredentialTestResult {
            ok: true,
            message: "自定义 OpenAI 密钥格式已记录（连通性需结合服务地址在实际翻译时验证）"
                .to_string(),
        }),
        _ => Ok(CredentialTestResult {
            ok: false,
            message: format!("未知供应商: {provider}"),
        }),
    }
}

fn is_gemini_translation_model(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if !lower.starts_with("gemini") {
        return false;
    }
    const EXCLUDED_TOKENS: &[&str] = &[
        "-tts",
        "-image",
        "-audio",
        "-transcribe",
        "robotics",
        "computer-use",
        "embedding",
        "aqa",
        "nano-banana",
        "-live",
        "customtools",
    ];
    !EXCLUDED_TOKENS.iter().any(|token| lower.contains(token))
}

#[tauri::command]
async fn fetch_provider_models(
    app: tauri::AppHandle,
    profile_id: String,
    base_url: Option<String>,
) -> Result<Vec<String>, String> {
    let profile = load_profiles(&app)?
        .into_iter()
        .find(|profile| profile.id == profile_id)
        .ok_or("找不到用于读取模型的 Key 记录")?;
    let provider = profile.provider;
    let secret = read_key_secret(&app, &profile_id)?;
    let provider = provider.trim().to_lowercase();
    let secret = secret.trim();
    if secret.is_empty() {
        return Err("API Key 为空，无法获取可用模型列表".to_string());
    }

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| format!("无法创建 HTTP 客户端: {e}"))?;

    match provider.as_str() {
        "gemini" => {
            let res = gemini_models_request(&client, secret)
                .send()
                .await
                .map_err(|e| format!("无法连接 Google 服务: {e}"))?;

            let status = res.status();
            if !status.is_success() {
                return Err(format!("Gemini API 响应异常 (HTTP {status})"));
            }

            let json: serde_json::Value = res
                .json()
                .await
                .map_err(|e| format!("解析 Gemini 响应失败: {e}"))?;

            let mut models = Vec::new();
            if let Some(list) = json.get("models").and_then(|v| v.as_array()) {
                for item in list {
                    let name = item.get("name").and_then(|n| n.as_str()).unwrap_or("");
                    let supported_methods = item
                        .get("supportedGenerationMethods")
                        .and_then(|m| m.as_array());

                    let can_generate = if let Some(methods) = supported_methods {
                        methods
                            .iter()
                            .any(|m| m.as_str() == Some("generateContent"))
                    } else {
                        true
                    };

                    if can_generate && !name.is_empty() {
                        let clean_name = name.strip_prefix("models/").unwrap_or(name);
                        if is_gemini_translation_model(clean_name) {
                            models.push(clean_name.to_string());
                        }
                    }
                }
            }

            models.sort_by(|a, b| b.cmp(a));
            models.dedup();

            if models.is_empty() {
                return Err("Gemini 云端没有返回可用于内容生成的模型".to_string());
            }

            Ok(models)
        }
        "deepseek" => {
            let url = "https://api.deepseek.com/models";
            let res = client
                .get(url)
                .header("Authorization", format!("Bearer {secret}"))
                .send()
                .await
                .map_err(|e| format!("无法连接 DeepSeek 服务: {e}"))?;

            let status = res.status();
            if !status.is_success() {
                return Err(format!("DeepSeek API 响应异常 (HTTP {status})"));
            }

            let json: serde_json::Value = res
                .json()
                .await
                .map_err(|e| format!("解析 DeepSeek 响应失败: {e}"))?;

            let mut models = Vec::new();
            if let Some(list) = json.get("data").and_then(|v| v.as_array()) {
                for item in list {
                    if let Some(id) = item.get("id").and_then(|i| i.as_str()) {
                        models.push(id.to_string());
                    }
                }
            }
            if models.is_empty() {
                return Err("DeepSeek 云端没有返回可用模型".to_string());
            }
            Ok(models)
        }
        "openai" | "custom_openai" => {
            let default_base = "https://api.openai.com/v1";
            let base = base_url
                .as_deref()
                .unwrap_or(default_base)
                .trim_end_matches('/');
            let url = format!("{base}/models");
            let res = client
                .get(&url)
                .header("Authorization", format!("Bearer {secret}"))
                .send()
                .await
                .map_err(|e| format!("无法连接 OpenAI 兼容接口: {e}"))?;

            let status = res.status();
            if !status.is_success() {
                return Err(format!("OpenAI API 响应异常 (HTTP {status})"));
            }

            let json: serde_json::Value = res
                .json()
                .await
                .map_err(|e| format!("解析模型列表失败: {e}"))?;

            let mut models = Vec::new();
            if let Some(list) = json.get("data").and_then(|v| v.as_array()) {
                for item in list {
                    if let Some(id) = item.get("id").and_then(|i| i.as_str()) {
                        models.push(id.to_string());
                    }
                }
            }
            models.sort();
            Ok(models)
        }
        _ => Err(format!("暂不支持自动查询供应商 '{provider}' 的模型列表")),
    }
}

#[tauri::command]
fn delete_key_profile(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let mut profiles = load_profiles(&app)?;
    if !profiles.iter().any(|profile| profile.id == id) {
        return Err("找不到要删除的 Key".to_string());
    }
    profiles.retain(|profile| profile.id != id);
    let _ = keyring_entry(&id)?.delete_credential();
    write_profiles(&app, &profiles)
}

fn resolve_project_root(
    env_root: Option<PathBuf>,
    resource_dir: Option<PathBuf>,
    exe_dir: Option<PathBuf>,
    manifest_parent: PathBuf,
) -> PathBuf {
    if let Some(root) = env_root {
        return root;
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(res_dir) = resource_dir {
        candidates.push(res_dir.join("_up_"));
        candidates.push(res_dir);
    }
    if let Some(parent) = exe_dir {
        // Tauri v2 bundles `../server` etc. into `_up_` on Windows/Linux and
        // `../Resources/_up_` on macOS. Always prefer bundled resources over
        // the build machine's checkout path.
        candidates.push(parent.join("_up_"));
        candidates.push(parent.join("../Resources/_up_"));
        candidates.push(parent.join("../Resources"));
        candidates.push(parent.clone());
        candidates.push(parent.join(".."));
    }
    for candidate in candidates {
        if candidate.join("server/main.py").exists() {
            return candidate;
        }
    }
    manifest_parent
}

fn project_root(app: &tauri::AppHandle) -> PathBuf {
    let env_root = std::env::var_os("MANGA_TRANSLATOR_ROOT").map(PathBuf::from);
    let resource_dir = app.path().resource_dir().ok();
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf));
    let manifest_parent = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
    resolve_project_root(env_root, resource_dir, exe_dir, manifest_parent)
}

fn model_cache_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    let model_dir = app_data_dir.join("models");
    fs::create_dir_all(&model_dir).map_err(|error| error.to_string())?;
    Ok(model_dir)
}

fn data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let path = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    fs::create_dir_all(&path).map_err(|error| error.to_string())?;
    Ok(path)
}

#[cfg(target_os = "macos")]
const RUNTIME_TARGET: &str = "macos-arm64";
#[cfg(target_os = "windows")]
const RUNTIME_TARGET: &str = "windows-x64";
#[cfg(target_os = "linux")]
const RUNTIME_TARGET: &str = "linux-x64";

fn runtime_python_path(runtime_root: &Path) -> PathBuf {
    #[cfg(windows)]
    return runtime_root.join("python/python.exe");
    #[cfg(not(windows))]
    return runtime_root.join("python/bin/python3");
}

struct RuntimeArchiveReader {
    files: Vec<fs::File>,
    current: usize,
}

impl Read for RuntimeArchiveReader {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        while self.current < self.files.len() {
            let count = self.files[self.current].read(buffer)?;
            if count > 0 {
                return Ok(count);
            }
            self.current += 1;
        }
        Ok(0)
    }
}

fn runtime_archive_parts(archive_path: &Path) -> Result<Vec<PathBuf>, String> {
    if archive_path.is_file() {
        return Ok(vec![archive_path.to_path_buf()]);
    }
    let file_name = archive_path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("内置 Python 运行时归档路径无效")?;
    let mut parts = Vec::new();
    for index in 0..1000 {
        let part = archive_path.with_file_name(format!("{file_name}.part-{index:03}"));
        if !part.is_file() {
            break;
        }
        parts.push(part);
    }
    if parts.is_empty() {
        return Err(format!(
            "安装包缺少内置 Python 3.11 运行时归档: {}",
            archive_path.display()
        ));
    }
    Ok(parts)
}

fn open_runtime_archive(archive_path: &Path) -> Result<RuntimeArchiveReader, String> {
    let files = runtime_archive_parts(archive_path)?
        .into_iter()
        .map(|part| {
            fs::File::open(&part).map_err(|error| {
                format!("无法打开内置 Python 运行时归档 {}: {error}", part.display())
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(RuntimeArchiveReader { files, current: 0 })
}

fn unpack_runtime_archive(archive_path: &Path, destination: &Path) -> Result<(), String> {
    let source = open_runtime_archive(archive_path)?;
    let decoder = flate2::read::GzDecoder::new(source);
    tar::Archive::new(decoder)
        .unpack(destination)
        .map_err(|error| format!("无法解压内置 Python 运行时: {error}"))
}

fn verified_runtime_digest(archive_path: &Path) -> Result<String, String> {
    let checksum_path = archive_path.with_extension("gz.sha256");
    let expected = fs::read_to_string(&checksum_path)
        .map_err(|error| format!("无法读取内置 Python 运行时校验值: {error}"))?
        .split_whitespace()
        .next()
        .ok_or("内置 Python 运行时校验值为空")?
        .to_lowercase();
    if expected.len() != 64 || !expected.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("内置 Python 运行时校验值格式无效".to_string());
    }
    let mut source = open_runtime_archive(archive_path)?;
    let mut digest = Sha256::new();
    // The Windows main thread can have only 1 MiB of stack in total.
    let mut buffer = vec![0_u8; 1024 * 1024];
    loop {
        let count = source
            .read(&mut buffer)
            .map_err(|error| format!("无法校验内置 Python 运行时: {error}"))?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
    }
    let actual = format!("{:x}", digest.finalize());
    if actual != expected {
        return Err(format!(
            "内置 Python 运行时校验失败（期望 {expected}，实际 {actual}）"
        ));
    }
    Ok(actual)
}

fn materialize_runtime(app: &tauri::AppHandle, root: &Path) -> Result<PathBuf, String> {
    let archive_path = root
        .join("runtime")
        .join(format!("python-{RUNTIME_TARGET}.tar.gz"));
    runtime_archive_parts(&archive_path)?;
    let digest = verified_runtime_digest(&archive_path)?;
    let base = data_dir(app)?.join("runtime");
    let destination = base.join(format!("python-3.11.16-{RUNTIME_TARGET}-{}", &digest[..16]));
    let python = runtime_python_path(&destination);
    if python.is_file() {
        return Ok(python);
    }

    fs::create_dir_all(&base).map_err(|error| error.to_string())?;
    let temporary = base.join(format!(".extract-{RUNTIME_TARGET}-{}", std::process::id()));
    if temporary.exists() {
        fs::remove_dir_all(&temporary).map_err(|error| error.to_string())?;
    }
    fs::create_dir_all(&temporary).map_err(|error| error.to_string())?;
    if let Err(error) = unpack_runtime_archive(&archive_path, &temporary) {
        let _ = fs::remove_dir_all(&temporary);
        return Err(error);
    }
    let extracted_python = runtime_python_path(&temporary);
    if !extracted_python.is_file() {
        let _ = fs::remove_dir_all(&temporary);
        return Err("内置 Python 运行时归档内容不完整".to_string());
    }
    if destination.exists() {
        fs::remove_dir_all(&destination).map_err(|error| error.to_string())?;
    }
    fs::rename(&temporary, &destination)
        .map_err(|error| format!("无法安装内置 Python 运行时到应用数据目录: {error}"))?;
    Ok(runtime_python_path(&destination))
}

fn embedded_python(app: &tauri::AppHandle, root: &Path) -> Result<PathBuf, String> {
    if let Some(path) = std::env::var_os("MANGA_TRANSLATOR_PYTHON").map(PathBuf::from) {
        if path.is_file() {
            return Ok(path);
        }
    }
    #[cfg(windows)]
    let bundled = root.join("runtime/python/python.exe");
    #[cfg(not(windows))]
    let bundled = root.join("runtime/python/bin/python3");
    if bundled.is_file() {
        return Ok(bundled);
    }
    #[cfg(debug_assertions)]
    {
        #[cfg(windows)]
        let development = root.join(".venv/Scripts/python.exe");
        #[cfg(not(windows))]
        let development = root.join(".venv/bin/python");
        if development.is_file() {
            return Ok(development);
        }
    }
    materialize_runtime(app, root)
}

fn reserve_loopback_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|error| format!("无法为本地翻译引擎选择端口：{error}"))?;
    let port = listener
        .local_addr()
        .map_err(|error| format!("无法读取本地翻译引擎端口：{error}"))?
        .port();
    drop(listener);
    Ok(port)
}

fn generate_nonce() -> Result<String, String> {
    let mut bytes = [0_u8; 32];
    fill_random(&mut bytes).map_err(|error| format!("无法生成本地会话密钥：{error}"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn wait_for_engine(child: &mut Child, port: u16, nonce: &str) -> Result<(), String> {
    // A first launch from an unsigned bundle can spend close to a minute in
    // macOS code-page validation and cold native-module imports (torch/OpenCV).
    // Keep polling so a clean machine is not rejected by a development-sized
    // ten-second timeout.
    for _ in 0..960 {
        if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
            return Err(format!("Python 引擎在握手前退出: {status}"));
        }
        if let Ok(mut stream) = TcpStream::connect(("127.0.0.1", port)) {
            let _ = stream.set_read_timeout(Some(std::time::Duration::from_millis(500)));
            let request = format!(
                "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Manga-Translator-Nonce: {nonce}\r\nConnection: close\r\n\r\n"
            );
            if stream.write_all(request.as_bytes()).is_ok() {
                let mut response = String::new();
                if stream.read_to_string(&mut response).is_ok()
                    && response.starts_with("HTTP/1.1 200")
                    && response.contains("manga-translator")
                {
                    return Ok(());
                }
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(125));
    }
    Err("Python 引擎启动后未能在 120 秒内通过身份健康检查".to_string())
}

fn spawn_backend_once(
    root: &Path,
    python: &Path,
    model_dir: &Path,
    app_data_dir: &Path,
) -> Result<ManagedBackend, String> {
    let port = reserve_loopback_port()?;
    let nonce = generate_nonce()?;
    let port_text = port.to_string();
    let model_dir_text = model_dir.to_string_lossy().into_owned();
    let data_dir_text = app_data_dir.to_string_lossy().into_owned();
    // The engine runs in its own process group, so a Ctrl+C or a killed app
    // never reaches it: it watches this pid and exits once the app is gone.
    let parent_pid_text = std::process::id().to_string();
    let mut command = Command::new(python);
    // AppImage's AppRun can point Python at its own usr/ tree. Let the
    // selected interpreter locate its own standard library and packages.
    command.env_remove("PYTHONHOME").env_remove("PYTHONPATH");
    command.current_dir(root).env("MT_WEB_NONCE", &nonce).args([
        "server/main.py",
        "--host",
        "127.0.0.1",
        "--port",
        &port_text,
        "--device",
        "limited",
        "--data-dir",
        &data_dir_text,
        "--model-dir",
        &model_dir_text,
        "--parent-pid",
        &parent_pid_text,
    ]);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let child = command
        .spawn()
        .map_err(|error| format!("无法启动内置 Python 引擎 (路径 {python:?})：{error}"))?;
    #[cfg(unix)]
    let pgid = child.id() as i32;
    #[cfg(windows)]
    let job = win_job::KillOnCloseJob::new().filter(|j| j.assign(&child));

    let mut managed = ManagedBackend {
        child,
        info: BackendInfo {
            base_url: format!("http://127.0.0.1:{port}"),
            nonce: nonce.clone(),
        },
        port,
        terminated: false,
        #[cfg(unix)]
        pgid,
        #[cfg(windows)]
        _job: job,
    };
    if let Err(error) = wait_for_engine(&mut managed.child, port, &nonce) {
        managed.terminate_group();
        return Err(error);
    }
    Ok(managed)
}

fn start_backend(app: &tauri::AppHandle) -> Result<ManagedBackend, String> {
    let root = project_root(app);
    let model_dir = model_cache_dir(app)?;
    let app_data_dir = data_dir(app)?;
    let python = embedded_python(app, &root)?;
    match spawn_backend_once(&root, &python, &model_dir, &app_data_dir) {
        Ok(managed) => Ok(managed),
        Err(first_error) if first_error.contains("在握手前退出") => {
            // Retry once with a fresh ephemeral port in case of a loopback bind collision.
            spawn_backend_once(&root, &python, &model_dir, &app_data_dir)
                .map_err(|second| format!("{first_error}；重试失败：{second}"))
        }
        Err(error) => Err(error),
    }
}

#[tauri::command]
async fn backend_info(
    app: tauri::AppHandle,
    state: tauri::State<'_, BackendProcess>,
) -> Result<Option<BackendInfo>, String> {
    {
        let mut guard = state.slot.lock().map_err(|_| "本地引擎状态锁已损坏")?;
        if !guard.managed {
            return Ok(None);
        }
        if let Some(backend) = guard.process.as_mut() {
            if backend
                .child
                .try_wait()
                .map_err(|error| error.to_string())?
                .is_none()
            {
                return Ok(Some(backend.info.clone()));
            }
        }
    }

    let app_for_restart = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app_for_restart.state::<BackendProcess>();
        let _restart_guard = state
            .restart_lock
            .lock()
            .map_err(|_| "本地引擎重启锁已损坏")?;

        let dead_backend = {
            let mut guard = state.slot.lock().map_err(|_| "本地引擎状态锁已损坏")?;
            if !guard.managed {
                return Ok(None);
            }
            if let Some(backend) = guard.process.as_mut() {
                if backend
                    .child
                    .try_wait()
                    .map_err(|error| error.to_string())?
                    .is_none()
                {
                    return Ok(Some(backend.info.clone()));
                }
            }
            guard.process.take()
        };
        if let Some(mut dead) = dead_backend {
            dead.terminate_group();
        }

        // Start outside `slot` lock so credential calls and app exit never block for 120s.
        let started = start_backend(&app_for_restart)?;
        let info = started.info.clone();
        let mut guard = state.slot.lock().map_err(|_| "本地引擎状态锁已损坏")?;
        if !guard.managed {
            drop(started);
            return Ok(None);
        }
        guard.process = Some(started);
        Ok(Some(info))
    })
    .await
    .map_err(|error| format!("本地引擎重启任务异常: {error}"))?
}

#[tauri::command]
async fn open_logs_window(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("logs-standalone") {
        let _ = existing.unminimize();
        let _ = existing.set_focus();
        return Ok(());
    }

    tauri::WebviewWindowBuilder::new(
        &app,
        "logs-standalone",
        tauri::WebviewUrl::App("/?view=logs-standalone".into()),
    )
    .title("Manga Translator - 运行诊断终端")
    .inner_size(880.0, 540.0)
    .min_inner_size(520.0, 320.0)
    .resizable(true)
    .build()
    .map_err(|e| e.to_string())?;

    Ok(())
}

// Both the source test and the installed application exercise the same
// authenticated handshake, shutdown path and port release.
fn verify_engine_lifecycle(mut engine: ManagedBackend) -> Result<(), String> {
    let port = engine.port;
    // Stay alive across a parent-watch interval, beyond the first handshake.
    std::thread::sleep(std::time::Duration::from_secs(3));
    wait_for_engine(&mut engine.child, port, &engine.info.nonce)?;
    engine.terminate_group();
    match engine.child.try_wait().map_err(|e| e.to_string())? {
        Some(status) if status.success() => {}
        status => return Err(format!("Engine did not exit cleanly: {status:?}")),
    }
    if TcpStream::connect(("127.0.0.1", port)).is_ok() {
        return Err("Engine port still in use after shutdown".into());
    }
    Ok(())
}

pub fn run() {
    let verify_install =
        std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--verify-install"));
    tauri::Builder::default()
        .manage(BackendProcess::new())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            backend_info,
            open_logs_window,
            list_key_profiles,
            save_key_profile,
            activate_key_profile,
            delete_key_profile,
            test_api_credential,
            test_saved_credential,
            fetch_provider_models
        ])
        .setup(|app| {
            if std::env::var("TAURI_SKIP_BACKEND").as_deref() != Ok("1") {
                let process = start_backend(app.handle()).map_err(std::io::Error::other)?;
                let backend = app.state::<BackendProcess>();
                let mut guard = backend.slot.lock().unwrap();
                guard.managed = true;
                guard.process = Some(process);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Manga Translator")
        .run(move |app, event| match event {
            tauri::RunEvent::Ready if verify_install => {
                let engine = app.state::<BackendProcess>().take_for_shutdown();
                let app = app.clone();
                std::thread::spawn(move || {
                    let result = engine
                        .ok_or_else(|| "Engine was not started".to_string())
                        .and_then(verify_engine_lifecycle);
                    if let Err(error) = result {
                        eprintln!("Installation check failed: {error}");
                        app.exit(1);
                    } else {
                        app.exit(0);
                    }
                });
            }
            tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. } => {
                let process = app.state::<BackendProcess>().take_for_shutdown();
                if let Some(mut process) = process {
                    process.terminate_group();
                }
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires uv sync --locked at the repository root"]
    fn desktop_engine_lifecycle() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let python = root.join(if cfg!(windows) {
            ".venv/Scripts/python.exe"
        } else {
            ".venv/bin/python"
        });
        let data = std::env::temp_dir().join(format!("引擎 smoke {}", generate_nonce().unwrap()));
        fs::create_dir(&data).unwrap();
        let started = std::time::Instant::now();
        let engine = spawn_backend_once(root, &python, &data.join("models"), &data).unwrap();
        let elapsed = started.elapsed();
        if let Some(path) = std::env::var_os("GITHUB_STEP_SUMMARY") {
            let mut summary = fs::OpenOptions::new()
                .append(true)
                .create(true)
                .open(path)
                .unwrap();
            writeln!(
                summary,
                "Engine launch to authenticated health: {elapsed:.2?}"
            )
            .unwrap();
        }
        verify_engine_lifecycle(engine).unwrap();
        fs::remove_dir_all(data).unwrap();
        assert!(
            elapsed.as_secs() < 60,
            "Development engine startup took {elapsed:?}"
        );
    }

    #[test]
    #[ignore = "requires an interactive native credential service"]
    fn test_keyring_roundtrip() {
        let entry = keyring_entry("test-key-id").unwrap();
        entry.set_password("my-secret-key").unwrap();
        let pwd = entry.get_password().unwrap();
        assert_eq!(pwd, "my-secret-key");
        entry.delete_credential().unwrap();
    }

    #[test]
    fn nonce_is_random_and_not_short() {
        let first = generate_nonce().unwrap();
        let second = generate_nonce().unwrap();
        assert_eq!(first.len(), 64);
        assert_ne!(first, second);
    }

    #[test]
    fn reserves_an_ephemeral_loopback_port() {
        assert!(reserve_loopback_port().unwrap() > 0);
    }

    #[test]
    fn gemini_request_keeps_the_api_key_out_of_the_url() {
        let client = reqwest::Client::new();
        let request = gemini_models_request(&client, "test-key").build().unwrap();
        assert_eq!(request.url().query(), None);
        assert_eq!(request.headers()["x-goog-api-key"], "test-key");
    }

    #[test]
    fn bundled_runtime_archive_preserves_the_expected_layout() {
        let base = std::env::temp_dir().join(format!(
            "manga-translator-runtime-test-{}-{}",
            std::process::id(),
            generate_nonce().unwrap()
        ));
        let source = base.join("source/python");
        let expected = runtime_python_path(&base.join("source"));
        fs::create_dir_all(expected.parent().unwrap()).unwrap();
        fs::write(&expected, b"embedded-python").unwrap();

        let archive_path = base.join("runtime.tar.gz");
        let archive_file = fs::File::create(&archive_path).unwrap();
        let encoder = flate2::write::GzEncoder::new(archive_file, flate2::Compression::default());
        let mut builder = tar::Builder::new(encoder);
        builder.append_dir_all("python", &source).unwrap();
        builder.into_inner().unwrap().finish().unwrap();
        let digest = Sha256::digest(fs::read(&archive_path).unwrap());
        fs::write(
            archive_path.with_extension("gz.sha256"),
            format!("{digest:x}  runtime.tar.gz\n"),
        )
        .unwrap();
        assert_eq!(
            verified_runtime_digest(&archive_path).unwrap(),
            format!("{digest:x}")
        );

        let destination = base.join("destination");
        fs::create_dir_all(&destination).unwrap();
        unpack_runtime_archive(&archive_path, &destination).unwrap();
        assert_eq!(
            fs::read(runtime_python_path(&destination)).unwrap(),
            b"embedded-python"
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn runtime_archive_rejects_a_bad_checksum() {
        let base = std::env::temp_dir().join(format!(
            "manga-translator-runtime-digest-test-{}-{}",
            std::process::id(),
            generate_nonce().unwrap()
        ));
        fs::create_dir_all(&base).unwrap();
        let archive_path = base.join("runtime.tar.gz");
        fs::write(&archive_path, b"archive").unwrap();
        fs::write(
            archive_path.with_extension("gz.sha256"),
            format!("{}\n", "0".repeat(64)),
        )
        .unwrap();
        assert!(verified_runtime_digest(&archive_path)
            .unwrap_err()
            .contains("校验失败"));
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn split_runtime_archive_is_verified_as_one_stream() {
        let base = std::env::temp_dir().join(format!(
            "manga-translator-runtime-parts-test-{}-{}",
            std::process::id(),
            generate_nonce().unwrap()
        ));
        fs::create_dir_all(&base).unwrap();
        let archive_path = base.join("runtime.tar.gz");
        let source = b"one logical archive split across installer resources";
        fs::write(
            archive_path.with_file_name("runtime.tar.gz.part-000"),
            &source[..19],
        )
        .unwrap();
        fs::write(
            archive_path.with_file_name("runtime.tar.gz.part-001"),
            &source[19..],
        )
        .unwrap();
        let digest = Sha256::digest(source);
        fs::write(
            archive_path.with_extension("gz.sha256"),
            format!("{digest:x}  runtime.tar.gz\n"),
        )
        .unwrap();

        assert_eq!(runtime_archive_parts(&archive_path).unwrap().len(), 2);
        // Test workers normally have more stack than the packaged Windows app.
        let actual = std::thread::Builder::new()
            .stack_size(512 * 1024)
            .spawn(move || verified_runtime_digest(&archive_path))
            .unwrap()
            .join()
            .unwrap()
            .unwrap();
        assert_eq!(actual, format!("{digest:x}"));
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn resolve_project_root_prefers_windows_up_bundle_over_manifest() {
        let base = std::env::temp_dir().join(format!(
            "manga-translator-root-test-{}-{}",
            std::process::id(),
            generate_nonce().unwrap()
        ));
        let exe_dir = base.join("install");
        let bundled = exe_dir.join("_up_");
        fs::create_dir_all(bundled.join("server")).unwrap();
        fs::write(bundled.join("server/main.py"), b"# bundled").unwrap();
        let fake_manifest = base.join("missing-checkout");

        let resolved =
            resolve_project_root(None, Some(exe_dir.clone()), Some(exe_dir), fake_manifest);
        assert_eq!(resolved, bundled);
        fs::remove_dir_all(base).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn windows_job_object_initializes_kill_on_close() {
        assert!(win_job::KillOnCloseJob::new().is_some());
    }
}
