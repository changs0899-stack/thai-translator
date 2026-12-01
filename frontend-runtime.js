(function attachTranslatorRuntime(root, factory) {
  root.TranslatorRuntime = factory();
})(globalThis, function createTranslatorRuntime() {
  "use strict";

  function normalizeSpeechPart(value) {
    return String(value == null ? "" : value)
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function joinSpeechParts(parts) {
    return parts.map(normalizeSpeechPart).filter(Boolean).join(" ")
      .replace(/\s+([,.;!?，。；！？：、])/g, "$1")
      .trim();
  }

  function normalizeVoiceLang(value) {
    return String(value || "").replace(/_/g, "-").toLowerCase();
  }

  function selectVoiceForLang(voices, lang) {
    const target = normalizeVoiceLang(lang);
    const primary = target.split("-")[0];
    if (!primary) return null;
    const candidates = (Array.isArray(voices) ? voices : []).map((voice, index) => {
      const voiceLang = normalizeVoiceLang(voice && voice.lang);
      const exact = voiceLang === target;
      const samePrimary = voiceLang.split("-")[0] === primary;
      return { voice, index, exact, samePrimary };
    }).filter((entry) => entry.voice && entry.samePrimary);
    candidates.sort((a, b) => {
      const score = (entry) => (entry.exact ? 100 : 50) + (entry.voice.localService ? 10 : 0);
      return score(b) - score(a) || a.index - b.index;
    });
    return candidates.length ? candidates[0].voice : null;
  }

  function createIndexedSpeechTracker() {
    const finals = new Map();
    let committedThrough = -1;
    let interim = "";
    function pendingText() {
      return joinSpeechParts(Array.from(finals.entries())
        .filter(([index]) => index > committedThrough)
        .sort((a, b) => a[0] - b[0])
        .map(([, text]) => text));
    }
    return {
      update(results) {
        const interimParts = [];
        Array.from(results || []).forEach((result, index) => {
          const alternative = result && result[0] ? result[0] : result;
          const text = normalizeSpeechPart(alternative && alternative.transcript);
          if (result && result.isFinal) {
            if (index > committedThrough) finals.set(index, text);
          } else if (text) {
            interimParts.push(text);
          }
        });
        interim = joinSpeechParts(interimParts);
        return { pending: pendingText(), interim };
      },
      commit() {
        for (const index of finals.keys()) committedThrough = Math.max(committedThrough, index);
        interim = "";
      },
      reset() {
        finals.clear();
        committedThrough = -1;
        interim = "";
      },
      getPending: pendingText,
      getInterim: () => interim,
    };
  }

  function tokenIdentity(token) {
    if (!token || typeof token !== "object") return "";
    if (typeof token.id === "string" && token.id) return `id:${token.id}`;
    if (token.start_ms === null || token.start_ms === undefined ||
        token.end_ms === null || token.end_ms === undefined) return "";
    const start = Number(token.start_ms);
    const end = Number(token.end_ms);
    if (Number.isFinite(start) && Number.isFinite(end)) {
      return `time:${start}:${end}:${token.speaker || ""}:${token.text || ""}`;
    }
    return "";
  }

  function createFinalTokenTracker() {
    const seen = new Set();
    let fallbackFinalCount = 0;
    let fallbackSignature = "";
    return {
      update(tokens) {
        const originals = (Array.isArray(tokens) ? tokens : [])
          .filter((token) => token && token.translation_status !== "translation");
        const finalTokens = originals.filter((token) => token.is_final);
        const interim = originals.filter((token) => !token.is_final);
        const keyed = finalTokens.length > 0 && finalTokens.every(tokenIdentity);
        let fresh;
        if (keyed) {
          fresh = finalTokens.filter((token) => {
            const key = tokenIdentity(token);
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          });
          fallbackFinalCount = finalTokens.length;
          fallbackSignature = finalTokens.map((token) => `${token.speaker || ""}:${token.text || ""}`).join("\u001f");
        } else if (finalTokens.length === 0) {
          fresh = [];
        } else {
          const signature = finalTokens.map((token) => `${token.speaker || ""}:${token.text || ""}`).join("\u001f");
          const duplicate = finalTokens.length === fallbackFinalCount && signature === fallbackSignature;
          const cumulative = finalTokens.length > fallbackFinalCount && fallbackFinalCount > 0 &&
            signature.startsWith(`${fallbackSignature}\u001f`);
          if (duplicate) fresh = [];
          else if (cumulative) fresh = finalTokens.slice(fallbackFinalCount);
          else fresh = finalTokens;
          fallbackFinalCount = finalTokens.length;
          fallbackSignature = signature;
        }
        return { fresh, interim };
      },
      reset() {
        seen.clear();
        fallbackFinalCount = 0;
        fallbackSignature = "";
      },
    };
  }

  function finiteTime(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function normalizeFeedRecord(record) {
    const source = record && typeof record === "object" ? record : {};
    const createdAt = finiteTime(source.createdAt, finiteTime(source.clientCreated, finiteTime(source.ts, 0)));
    const updatedAt = finiteTime(source.updatedAt, finiteTime(source.ts, createdAt));
    const clientId = String(source.id || source.clientId || "");
    return {
      ...source,
      id: clientId,
      createdAt,
      updatedAt,
      th: String(source.th || ""),
      zh: String(source.zh || ""),
      note: String(source.note || ""),
      spk: String(source.spk || ""),
      sourceCode: String(source.sourceCode || source.sourceLang || ""),
      targetCode: String(source.targetCode || source.targetLang || ""),
      me: Boolean(source.me),
      fine: Boolean(source.fine),
    };
  }

  function feedRecordKey(record) {
    if (record.id) return `id:${record.id}`;
    return `legacy:${JSON.stringify([
      record.createdAt, record.time || "", record.th, record.zh,
      record.note, record.me, record.fine, record.spk,
    ])}`;
  }

  function mergeFeedRecords(...sources) {
    const limit = 60;
    const merged = new Map();
    for (const source of sources) {
      if (!Array.isArray(source)) continue;
      for (const raw of source) {
        const record = normalizeFeedRecord(raw);
        const key = feedRecordKey(record);
        const existing = merged.get(key);
        if (!existing) {
          merged.set(key, record);
          continue;
        }
        // 相同时间时后一个来源优先；调用方把本地新记录放在最后即可保留它们。
        const preferred = record.updatedAt >= existing.updatedAt ? record : existing;
        const other = preferred === record ? existing : record;
        merged.set(key, { ...other, ...preferred });
      }
    }
    return Array.from(merged.values())
      .sort((a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt || feedRecordKey(a).localeCompare(feedRecordKey(b)))
      .slice(0, limit);
  }

  return {
    normalizeSpeechPart,
    joinSpeechParts,
    selectVoiceForLang,
    createIndexedSpeechTracker,
    createFinalTokenTracker,
    normalizeFeedRecord,
    mergeFeedRecords,
  };
});
