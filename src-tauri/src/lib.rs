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

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BackendInfo {
    base_url: String,
    nonce: String,
}

struct ManagedBackend {
    child: Child,
    info: BackendInfo,
    #[cfg(unix)]
    pgid: i32,
}

impl ManagedBackend {
    fn terminate_group(&mut self) {
        #[cfg(unix)]
        {
            if self.pgid > 0 {
                unsafe {
                    libc::kill(-self.pgid, libc::SIGTERM);
                }
                std::thread::sleep(std::time::Duration::from_millis(150));
                unsafe {
                    libc::kill(-self.pgid, libc::SIGKILL);
                }
            }
        }
        #[cfg(windows)]
        {
            let _ = Command::new("taskkill")
                .args(["/PID", &self.child.id().to_string(), "/T", "/F"])
                .status();
        }
        let _ = self.child.kill();
    }
}

impl Drop for ManagedBackend {
    fn drop(&mut self) {
        self.terminate_group();
    }
}

struct BackendProcess(Mutex<Option<ManagedBackend>>);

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
        Self { id: profile.id.clone(), provider: profile.provider.clone(), label: profile.label.clone(), created_at: profile.created_at }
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
    let dir = app.path().app_data_dir().map_err(|error| error.to_string())?;
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    Ok(dir.join("credentials.json"))
}

fn keyring_entry(id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEY_SERVICE, id).map_err(|error| error.to_string())
}

fn load_profiles(app: &tauri::AppHandle) -> Result<Vec<KeyProfile>, String> {
    let path = profiles_path(app)?;
    if !path.exists() { return Ok(Vec::new()); }
    let disk: Vec<DiskKeyProfile> = serde_json::from_slice(&fs::read(path).map_err(|error| error.to_string())?).map_err(|error| error.to_string())?;
    let mut migrated = false;
    let profiles: Vec<KeyProfile> = disk.iter().map(|item| {
        if let Some(secret) = item.secret.as_ref().filter(|value| !value.is_empty()) {
            keyring_entry(&item.id)?.set_password(secret).map_err(|error| error.to_string())?;
            migrated = true;
        }
        Ok(KeyProfile::from(item))
    }).collect::<Result<_, String>>()?;
    if migrated { write_profiles(app, &profiles)?; }
    Ok(profiles)
}

fn write_profiles(app: &tauri::AppHandle, profiles: &[KeyProfile]) -> Result<(), String> {
    let path = profiles_path(app)?;
    fs::write(&path, serde_json::to_vec_pretty(profiles).map_err(|error| error.to_string())?).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|error| error.to_string())?;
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
    Ok(load_profiles(&app)?.into_iter().filter(|profile| profile.provider == provider).collect())
}

#[tauri::command]
fn save_key_profile(app: tauri::AppHandle, input: SaveKeyProfile) -> Result<KeyProfile, String> {
    let provider = input.provider.trim().to_lowercase();
    if !matches!(provider.as_str(), "gemini" | "deepseek" | "custom_openai") { return Err("不支持的 Key 供应商".to_string()); }
    let label = input.label.trim();
    if label.is_empty() { return Err("请为 Key 起一个名称".to_string()); }
    let mut profiles = load_profiles(&app)?;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|error| error.to_string())?.as_millis() as u64;
    let profile = if let Some(id) = input.id {
        let existing = profiles.iter_mut().find(|profile| profile.id == id).ok_or("找不到要编辑的 Key")?;
        if existing.provider != provider { return Err("不能改变已保存 Key 的供应商".to_string()); }
        existing.label = label.to_string();
        if let Some(secret) = input.secret.filter(|value| !value.trim().is_empty()) {
            keyring_entry(&existing.id)?.set_password(&secret).map_err(|error| error.to_string())?;
        }
        existing.clone()
    } else {
        let secret = input.secret.filter(|value| !value.trim().is_empty()).ok_or("请输入 API Key")?;
        let profile = KeyProfile { id: format!("{}-{}", provider, now), provider, label: label.to_string(), created_at: now };
        keyring_entry(&profile.id)?.set_password(&secret).map_err(|error| error.to_string())?;
        profiles.push(profile.clone());
        profile
    };
    write_profiles(&app, &profiles)?;
    Ok(profile)
}

#[tauri::command]
fn read_key_secret(app: &tauri::AppHandle, id: &str) -> Result<String, String> {
    if !load_profiles(&app)?.iter().any(|profile| profile.id == id) {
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
        .0
        .lock()
        .map_err(|_| "本地引擎状态锁已损坏")?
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
async fn test_saved_credential(app: tauri::AppHandle, id: String) -> Result<CredentialTestResult, String> {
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
async fn test_api_credential(provider: String, secret: String) -> Result<CredentialTestResult, String> {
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
                    message: format!("Gemini 验证失败 (HTTP {}): {}", status.as_u16(), clean_detail),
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
            message: "自定义 OpenAI 密钥格式已记录（连通性需结合服务地址在实际翻译时验证）".to_string(),
        }),
        _ => Ok(CredentialTestResult {
            ok: false,
            message: format!("未知供应商: {provider}"),
        }),
    }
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
                        if clean_name.starts_with("gemini") {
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
            let base = base_url.as_deref().unwrap_or(default_base).trim_end_matches('/');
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
    if !profiles.iter().any(|profile| profile.id == id) { return Err("找不到要删除的 Key".to_string()); }
    profiles.retain(|profile| profile.id != id);
    let _ = keyring_entry(&id)?.delete_credential();
    write_profiles(&app, &profiles)
}

fn project_root() -> PathBuf {
    if let Some(root) = std::env::var_os("MANGA_TRANSLATOR_ROOT").map(PathBuf::from) {
        return root;
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            // A released app must prefer its bundled sources over the build
            // machine's checkout, which might no longer exist on another Mac.
            for candidate in [
                parent.join("../Resources/_up_"),
                parent.join("../Resources"),
                parent.to_path_buf(),
                parent.join(".."),
            ] {
                if candidate.join("server/main.py").exists() {
                    return candidate;
                }
            }
        }
    }
    let manifest_parent = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
    if manifest_parent.join("server/main.py").exists() {
        return manifest_parent;
    }
    manifest_parent
}

fn model_cache_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let app_data_dir = app.path().app_data_dir().map_err(|error| error.to_string())?;
    let model_dir = app_data_dir.join("models");
    fs::create_dir_all(&model_dir).map_err(|error| error.to_string())?;
    Ok(model_dir)
}

fn data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let path = app.path().app_data_dir().map_err(|error| error.to_string())?;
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
            fs::File::open(&part)
                .map_err(|error| format!("无法打开内置 Python 运行时归档 {}: {error}", part.display()))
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
    let mut buffer = [0_u8; 1024 * 1024];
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
    let destination = base.join(format!(
        "python-3.11.16-{RUNTIME_TARGET}-{}",
        &digest[..16]
    ));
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

fn start_backend(app: &tauri::AppHandle) -> Result<ManagedBackend, String> {
    let root = project_root();
    let model_dir = model_cache_dir(app)?;
    let app_data_dir = data_dir(app)?;
    let python = embedded_python(app, &root)?;
    let port = reserve_loopback_port()?;
    let nonce = generate_nonce()?;
    let port_text = port.to_string();
    let model_dir_text = model_dir.to_string_lossy().into_owned();
    let data_dir_text = app_data_dir.to_string_lossy().into_owned();
    let mut command = Command::new(&python);
    command
        .current_dir(&root)
        .env("MT_WEB_NONCE", &nonce)
        .args([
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
    ]);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn().map_err(|error| {
        format!(
            "无法启动内置 Python 引擎 (路径 {:?})：{error}",
            python
        )
    })?;
    if let Err(error) = wait_for_engine(&mut child, port, &nonce) {
        let _ = child.kill();
        return Err(error);
    }
    #[cfg(unix)]
    let pgid = child.id() as i32;

    Ok(ManagedBackend {
        child,
        info: BackendInfo {
            base_url: format!("http://127.0.0.1:{port}"),
            nonce,
        },
        #[cfg(unix)]
        pgid,
    })
}

#[tauri::command]
fn backend_info(app: tauri::AppHandle, state: tauri::State<'_, BackendProcess>) -> Result<Option<BackendInfo>, String> {
    let mut guard = state.0.lock().map_err(|_| "本地引擎状态锁已损坏")?;
    let exited = match guard.as_mut() {
        Some(backend) => backend.child.try_wait().map_err(|error| error.to_string())?.is_some(),
        None => false,
    };
    if exited {
        guard.take();
        guard.replace(start_backend(&app)?);
    }
    Ok(guard.as_ref().map(|backend| backend.info.clone()))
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

pub fn run() {
    tauri::Builder::default()
        .manage(BackendProcess(Mutex::new(None)))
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
                app.state::<BackendProcess>()
                    .0
                    .lock()
                    .unwrap()
                    .replace(process);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Manga Translator")
        .run(|app, event| {
            match event {
                tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. } => {
                    if let Ok(mut guard) = app.state::<BackendProcess>().0.lock() {
                        if let Some(mut process) = guard.take() {
                            process.terminate_group();
                        }
                    }
                }
                _ => {}
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let encoder = flate2::write::GzEncoder::new(
            archive_file,
            flate2::Compression::default(),
        );
        let mut builder = tar::Builder::new(encoder);
        builder.append_dir_all("python", &source).unwrap();
        builder.into_inner().unwrap().finish().unwrap();
        let digest = Sha256::digest(fs::read(&archive_path).unwrap());
        fs::write(
            archive_path.with_extension("gz.sha256"),
            format!("{digest:x}  runtime.tar.gz\n"),
        )
        .unwrap();
        assert_eq!(verified_runtime_digest(&archive_path).unwrap(), format!("{digest:x}"));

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
        fs::write(archive_path.with_extension("gz.sha256"), format!("{}\n", "0".repeat(64)))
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
        fs::write(archive_path.with_file_name("runtime.tar.gz.part-000"), &source[..19]).unwrap();
        fs::write(archive_path.with_file_name("runtime.tar.gz.part-001"), &source[19..]).unwrap();
        let digest = Sha256::digest(source);
        fs::write(
            archive_path.with_extension("gz.sha256"),
            format!("{digest:x}  runtime.tar.gz\n"),
        )
        .unwrap();

        assert_eq!(runtime_archive_parts(&archive_path).unwrap().len(), 2);
        assert_eq!(verified_runtime_digest(&archive_path).unwrap(), format!("{digest:x}"));
        fs::remove_dir_all(base).unwrap();
    }
}
