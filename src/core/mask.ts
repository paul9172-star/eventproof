/**
 * 표시·저장 산출물용 PII/시크릿 마스킹.
 *
 * 판정은 원본 값으로 하고, HTML/JSON/PR 코멘트/CLI/baseline처럼
 * 밖으로 나가는 문자열과 객체에만 이 모듈을 적용한다.
 * 패턴 기반이라 알려지지 않은 형식까지 보장하지는 못한다.
 */

export const MASK = '***';

function decodeLoose(s: string): string {
  try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return s; }
}

/** 키 이름이 개인정보·자격증명을 담는 것으로 보이는지 판단한다. */
export function isSensitiveKey(rawKey: string): boolean {
  let key = decodeLoose(rawKey).trim().replace(/^["']|["']$/g, '');
  // GA4 ep.email / epn.value / up.user_id 같은 접두사는 떼고 본다.
  key = key.replace(/^(?:ep|epn|up)\./i, '').replace(/^\$/, '');
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  const parts = spaced.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const compact = parts.join('');
  if (!compact) return false;

  const exact = new Set([
    'uid', 'cid', 'sid', 'gclid', 'fbclid', 'msclkid', 'ttclid',
    'email', 'phone', 'mobile', 'telephone', 'address', 'dob',
    'password', 'passwd', 'secret', 'authorization', 'cookie', 'jwt', 'otp', 'ssn', 'rrn',
  ]);
  if (exact.has(compact)) return true;
  if (parts.some((p) => ['password', 'passwd', 'secret', 'credential', 'credentials', 'authorization', 'cookie', 'jwt', 'otp', 'ssn', 'rrn', 'email', 'phone', 'mobile', 'telephone', 'address'].includes(p))) return true;
  if (/(?:apikey|accesskey|privatekey|secretkey|clientsecret|refreshtoken|accesstoken|idtoken|authtoken|sessiontoken|sessionkey|verificationcode|cardnumber|creditcard|residentregistration|socialsecurity)/.test(compact)) return true;

  // token_count 같은 사용량 지표는 시크릿이 아니다.
  if (parts.includes('token') && !parts.some((p) => ['count', 'total', 'usage', 'limit', 'tokens'].includes(p))) return true;
  if (parts.includes('session') && parts.some((p) => ['id', 'key', 'token'].includes(p))) return true;
  if (parts.includes('card') && parts.some((p) => ['number', 'no', 'num'].includes(p))) return true;
  if (parts.includes('birth') || compact.includes('dateofbirth') || compact.includes('birthdate')) return true;
  if (parts.some((p) => ['user', 'customer', 'member', 'account', 'distinct', 'device'].includes(p)) &&
      parts.some((p) => ['id', 'email', 'phone', 'name', 'key'].includes(p))) return true;
  if (parts.includes('user') && parts.includes('name')) return true;
  return false;
}

function luhnOk(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
    alt = !alt;
  }
  return digits.length >= 13 && sum % 10 === 0;
}

function plausibleRrn(digits: string): boolean {
  const month = Number(digits.slice(2, 4));
  const day = Number(digits.slice(4, 6));
  return month >= 1 && month <= 12 && day >= 1 && day <= 31 && /^[1-8]$/.test(digits[6] ?? '');
}

const SEP = String.raw`(?:[-. ]|%2d|%20)`;

/** 문자열 안의 이메일·전화·카드·주민번호·토큰 패턴과 민감 키 값을 마스킹한다. */
export function maskText(input: unknown): string {
  let out = String(input ?? '');

  // URL userinfo: https://user:password@host
  out = out.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/@\s:]+(?::[^/@\s]*)?@/gi, `$1${MASK}@`);
  // Authorization 헤더 값
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${MASK}`);
  // JWT와 잘 알려진 API 키 접두사
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, MASK);
  out = out.replace(/\b(?:sk-(?:live|test|proj)-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, MASK);

  // 키=값 / "키": "값" / 키: 값 — 민감한 키 이름이면 값 전체를 가린다.
  // URL 쿼리(access_token=...&email=...)와 GA4 ep.email=...도 여기서 잡힌다.
  out = out.replace(
    /(["']?)([A-Za-z_$][A-Za-z0-9_$.-]*(?:%[0-9A-Fa-f]{2}[A-Za-z0-9_$.-]*)*)\1(\s*[:=]\s*)("[^"]*"|'[^']*'|[^&\s,;}\]]+)/g,
    (whole, quote: string, key: string, sep: string, rawValue: string) => {
      if (!isSensitiveKey(key)) return whole;
      const q = rawValue.startsWith('"') ? '"' : rawValue.startsWith("'") ? "'" : '';
      return `${quote}${key}${quote}${sep}${q}${MASK}${q}`;
    },
  );

  // 이메일 (URL 인코딩된 %40 포함)
  out = out.replace(/\b[A-Za-z0-9._%+-]+(?:@|%40)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gi, MASK);

  // 주민등록번호 패턴 (구분자 유무, 인코딩된 하이픈 포함)
  out = out.replace(new RegExp(String.raw`\b(\d{6})(?:${SEP})?([1-8]\d{6})\b`, 'gi'), (whole, a: string, b: string) =>
    plausibleRrn(a + b) ? MASK : whole);

  // 한국 전화번호: 휴대폰(+82 포함), 지역번호(구분자 있는 형태)
  out = out.replace(new RegExp(String.raw`(?:\+82|%2b82)${SEP}?0?1[016789]${SEP}?\d{3,4}${SEP}?\d{4}\b`, 'gi'), MASK);
  out = out.replace(new RegExp(String.raw`\b01[016789]${SEP}?\d{3,4}${SEP}?\d{4}\b`, 'gi'), MASK);
  out = out.replace(new RegExp(String.raw`\b0(?:2|[3-6][1-5]|70|80)${SEP}\d{3,4}${SEP}\d{4}\b`, 'gi'), MASK);

  // 카드번호: 구분자 포함 13~19자리 중 Luhn 검사를 통과하는 것만 (금액·ID 오탐 방지)
  out = out.replace(/\b(?:\d[ -]?){12,18}\d\b/g, (whole) => {
    const digits = whole.replace(/\D/g, '');
    return digits.length >= 13 && digits.length <= 19 && luhnOk(digits) ? MASK : whole;
  });

  return out;
}

/** URL 쿼리·프래그먼트의 민감 파라미터와 userinfo를 마스킹한다. */
export function maskUrl(input: unknown): string {
  const s = String(input ?? '');
  try {
    const url = new URL(s);
    if (url.username || url.password) { url.username = MASK; url.password = ''; }
    for (const [key, value] of [...url.searchParams.entries()]) {
      if (isSensitiveKey(key)) url.searchParams.set(key, MASK);
      else {
        const masked = maskText(value);
        if (masked !== value) url.searchParams.set(key, masked);
      }
    }
    url.pathname = maskText(url.pathname);
    if (url.hash) url.hash = maskText(url.hash);
    return maskText(url.toString());
  } catch {
    return maskText(s);
  }
}

/**
 * 객체를 깊은 복사하며 마스킹한다. 원본은 바꾸지 않는다(판정용 원본 보존).
 * 스크린샷 data URL은 이미지라 패턴 마스킹 대상에서 제외한다.
 */
export function maskValue<T>(value: T, key?: string): T {
  if (key !== undefined && isSensitiveKey(key)) return MASK as T;
  if (typeof value === 'string') {
    if (key === 'screenshotDataUrl') return value;
    return (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? maskUrl(value) : maskText(value)) as T;
  }
  if (typeof value === 'number') {
    const digits = String(value);
    if (/^\d+$/.test(digits) && maskText(digits) !== digits) return MASK as T;
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => maskValue(v)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = maskValue(v, k);
    return out as T;
  }
  return value;
}

/** 패킷 미리보기: 마스킹 후 길이 제한. */
export function maskPreview(s: string): string {
  return maskText(s).slice(0, 500);
}
