"""grsai 内部接口客户端：复刻站点前端的 xtx 签名，供采集脚本和后续页面复用。

站点没有公开统计接口，但消费日志页面实际调用的是 eb.grsaiapi.com 上的
/client/grsai/getCreditsLogList。登录态是一个 localStorage 里的 token，
每个请求再带一个由 getConfig 下发的 kis/ra1/ra2/random 计算出的 xtx。
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import stat
from dataclasses import dataclass
from pathlib import Path

import httpx
from cryptography.hazmat.primitives import padding
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

DEFAULT_BASE_URL = "https://eb.grsaiapi.com"
_SPLIT_MARK = "=sj+Ow2R/v"
_ORIGIN = "https://grsai.ai"


class GrsaiError(RuntimeError):
    def __init__(self, message: str, code: int | None = None):
        super().__init__(message)
        self.code = code


def _aes_decrypt(ciphertext: bytes, key: bytes, iv: bytes) -> bytes:
    if len(key) not in (16, 24, 32):
        raise GrsaiError(f"grsai 签名密钥长度异常：{len(key)}")
    if len(iv) != 16:
        raise GrsaiError(f"grsai 签名 IV 长度异常：{len(iv)}")
    decryptor = Cipher(algorithms.AES(key), modes.CBC(iv)).decryptor()
    unpadder = padding.PKCS7(128).unpadder()
    return unpadder.update(decryptor.update(ciphertext) + decryptor.finalize()) + unpadder.finalize()


def _aes_encrypt(plaintext: bytes, key: bytes, iv: bytes) -> bytes:
    padder = padding.PKCS7(128).padder()
    encryptor = Cipher(algorithms.AES(key), modes.CBC(iv)).encryptor()
    return encryptor.update(padder.update(plaintext) + padder.finalize()) + encryptor.finalize()


def _sorted_payload(payload: dict) -> str:
    """与前端 JSON.stringify + atob 拼接的顺序和转义保持一致。"""
    parts: list[str] = []
    for name in sorted(payload):
        value = payload[name]
        if value is None:
            continue
        text = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
        parts.append(f"{name}={base64.b64encode(text.encode('utf-8')).decode('ascii')}")
    return "".join(parts)


@dataclass
class GrsaiSession:
    token: str
    kis: str = ""
    ra1: str = ""
    ra2: str = ""
    random: int = 0
    is_auth: bool = False
    email: str = ""
    nick_name: str = ""

    @property
    def token_expires_at(self) -> int | None:
        return token_expiry(self.token)


def token_expiry(token: str) -> int | None:
    """不校验签名，只读 JWT 的 exp，供提示 token 剩余有效期。"""
    try:
        body = token.split(".")[1]
        body += "=" * (-len(body) % 4)
        value = json.loads(base64.urlsafe_b64decode(body.encode("ascii")))
        return int(value["exp"])
    except (IndexError, KeyError, ValueError, TypeError):
        return None


def sign_payload(payload: dict, session: GrsaiSession) -> str:
    if not session.kis or not session.token:
        return ""
    try:
        raw_kis = base64.b64decode(session.kis).decode("utf-8")
    except (ValueError, UnicodeDecodeError) as e:
        raise GrsaiError(f"grsai 签名材料解析失败：{e}") from e
    parts = raw_kis.split(_SPLIT_MARK)
    digits = [int(ch) for ch in str(session.random)]
    if len(digits) < 8:
        raise GrsaiError("grsai 签名材料 random 长度异常")
    first, last = digits[0], digits[-1]
    try:
        key_index = int("".join(str(d) for d in digits[2:2 + first]))
        iv_index = int("".join(str(d) for d in digits[4 + first:4 + first + last]))
        key_material = parts[key_index].encode("utf-8")
        iv_material = parts[iv_index].encode("utf-8")
    except (IndexError, ValueError) as e:
        raise GrsaiError(f"grsai 签名材料索引异常：{e}") from e
    aes_key = _aes_decrypt(base64.b64decode(session.ra1), key_material, iv_material)
    aes_iv = _aes_decrypt(base64.b64decode(session.ra2), key_material, iv_material)
    digest_input = _aes_encrypt(_sorted_payload(payload).encode("utf-8"), aes_key, aes_iv)
    return hashlib.md5(base64.b64encode(digest_input)).hexdigest()


def write_token_file(path: Path, token: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(token.strip(), encoding="utf-8")
    os.replace(tmp, path)
    try:
        os.chmod(path, stat.S_IRUSR | stat.S_IWUSR)
    except OSError:
        pass


class GrsaiClient:
    def __init__(self, token: str = "", base_url: str = DEFAULT_BASE_URL, timeout: float = 30.0,
                 transport: httpx.BaseTransport | None = None):
        self.base_url = base_url.rstrip("/")
        self.token = (token or "").strip()
        self.session: GrsaiSession | None = None
        self._http = httpx.Client(timeout=timeout, transport=transport, trust_env=False)

    def close(self) -> None:
        self._http.close()

    def __enter__(self) -> "GrsaiClient":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    def _check(self, response: httpx.Response) -> dict:
        try:
            body = response.json()
        except ValueError as e:
            raise GrsaiError(f"grsai 返回非 JSON（HTTP {response.status_code}）") from e
        code = body.get("code")
        if code != 0:
            message = body.get("msg") or body.get("message") or ""
            if code == -10000:
                message = "登录态失效或签名校验失败，请重新绑定 token"
            raise GrsaiError(message or f"grsai 返回 code={code}", code=code)
        return body.get("data") or {}

    def _headers(self, payload: dict) -> dict:
        return {
            "Content-Type": "application/json",
            "Origin": _ORIGIN,
            "Referer": _ORIGIN + "/",
            "Authorization": self.token,
            "xtx": sign_payload(payload, self.session) if self.session else "",
        }

    def bootstrap(self) -> GrsaiSession:
        """取一次 kis/ra1/ra2/random，并用返回的 token 覆盖旧的（会自动续期）。"""
        payload = {"token": self.token, "referrer": ""}
        response = self._http.post(f"{self.base_url}/client/common/getConfig", json=payload,
                                   headers=self._headers(payload))
        data = self._check(response)
        self.session = GrsaiSession(
            token=str(data.get("token") or self.token),
            kis=str(data.get("kis") or ""),
            ra1=str(data.get("ra1") or ""),
            ra2=str(data.get("ra2") or ""),
            random=int(data.get("random") or 0),
            is_auth=bool(data.get("isAuth")),
            email=str(data.get("email") or ""),
            nick_name=str(data.get("nickName") or ""),
        )
        self.token = self.session.token
        return self.session

    def post(self, path: str, payload: dict) -> dict:
        if self.session is None:
            self.bootstrap()
        assert self.session is not None
        response = self._http.post(f"{self.base_url}{path}", json=payload, headers=self._headers(payload))
        return self._check(response)

    def credits_logs(self, page: int = 1, limit: int = 50, locale: str = "zh",
                     task_id: str | None = None) -> dict:
        """消费日志分页查询。task_id 精确匹配单条，是服务端唯一支持的过滤；totalPage 不受过滤影响。"""
        payload: dict = {"page": page, "limit": limit, "locale": locale}
        if task_id:
            payload["taskId"] = task_id
        return self.post("/client/grsai/getCreditsLogList", payload)

    def consumption(self, start_time: int, end_time: int) -> list[dict]:
        """站点“消耗查询”的汇总口径：按日期×模型×API Key，已扣减退款。"""
        data = self.post("/client/grsai/getConsumption",
                         {"startTime": int(start_time), "endTime": int(end_time)})
        rows = data.get("list")
        return rows if isinstance(rows, list) else []

    def send_login_mail(self, mail: str) -> dict:
        return self.post("/client/auth/mailSendMail", {"mail": mail})

    def mail_login(self, mail: str, code: str) -> GrsaiSession:
        data = self.post("/client/auth/mailLogin", {"mail": mail, "code": code})
        token = str(data.get("token") or "")
        if not token:
            raise GrsaiError("grsai 登录未返回 token")
        self.token = token
        self.session = None
        return self.bootstrap()
