export function displayName(user) {
  return [user.first_name, user.last_name].filter(Boolean).join(" ");
}

// Only explicit solicitations justify local refusal. A name, handle, URL,
// job title or topic in isolation is not enough.
const CJK_SOLICITATION = /(?:廣告招商|广告招商|廣告招租|广告招租|廣告位招租|广告位招租|廣告位出租|广告位出租|付費推廣接單|付费推广接单|接單代發廣告|接单代发广告|出售電報帳號|出售电报账号|賬號批發|账号批发|博彩代理招募|博彩代理招人|刷單返利|刷单返利|點擊領取免費空投|点击领取免费空投)/u;
const CJK_PITCH = /(?:商務合作|商务合作|廣告投放|广告投放|有償推廣|有偿推广|付費推廣|付费推广|廣告合作|广告合作)/u;
const CJK_CONTACT = /(?:私聊|私訊|私信|聯絡|联络|聯繫|联系|加微信|加qq)/iu;
const EN_PITCH = /\b(?:paid (?:ads?|promos?|promotions?)|(?:ad|advertising) (?:space|slots?)|sponsored posts?)\b/iu;
const EN_CONTACT = /\b(?:dm|contact|message)\s+(?:me\s+|us\s+)?(?:for|to book)\b|\b(?:for sale|available to book)\b/iu;
const EN_SALE = /\b(?:buy|sell|selling|bulk)\s+(?:aged\s+)?(?:telegram|discord|gmail)\s+accounts?\b/iu;
const DISCLAIMER = /(?:拒絕|拒绝|禁止|謝絕|谢绝|不要|不接|勿|反對|反对|嚴禁|严禁|不做|防範|防范|防騙|防骗)\s*|\b(?:no|never|don['’]t|do not|against|stop|report|beware of)\b/iu;

export function hasObviousAdName(name) {
  const normalized = name.normalize("NFKC").replace(/\p{Cf}/gu, "");
  if (DISCLAIMER.test(normalized)) return false;
  const compact = normalized.replace(/[\s\p{P}]/gu, "");
  const english = normalized.replace(/[\s\p{P}\p{S}]+/gu, " ").trim();
  return CJK_SOLICITATION.test(compact)
    || (CJK_PITCH.test(compact) && (CJK_CONTACT.test(compact) || /@[a-z][a-z0-9_]{4,}/iu.test(normalized)))
    || EN_SALE.test(english)
    || (EN_PITCH.test(english) && EN_CONTACT.test(english));
}
