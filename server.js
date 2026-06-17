// ===================================================================
//  صانع البرومبت الاحترافي — خادم محلي بدون أي مكتبات خارجية
//  يحوّل نصك العربي إلى برومبت إنجليزي احترافي عبر نموذج DeepSeek
//  ويطبّق قواعد هندسة البرومبت المستخرجة من الملف.
// ===================================================================

const http = require("http");
const fs = require("fs");
const path = require("path");

// تحميل المتغيرات من ملف .env (بدون أي مكتبات خارجية)
(function loadEnv() {
  try {
    const txt = fs.readFileSync(path.join(__dirname, ".env"), "utf8");
    for (const line of txt.split("\n")) {
      const m = line.match(/^\s*([\w.-]+)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      if (!(m[1] in process.env)) process.env[m[1]] = v;
    }
  } catch {
    /* لا يوجد ملف .env — سنعتمد على متغيرات البيئة */
  }
})();

const PORT = process.env.PORT || 5050;
const API_URL = "https://integrate.api.nvidia.com/v1/chat/completions";
const MODEL = process.env.NVIDIA_MODEL || "deepseek-ai/deepseek-v4-pro";
const API_KEY = process.env.NVIDIA_API_KEY || "";

// ---- القواعد (الـ system prompt) المستخرجة من ملف القواعد ----
const SYSTEM_PROMPT = `You are an elite prompt engineer. You transform a user's raw, informal request—often written briefly in Arabic—into a single, polished, professional prompt written in ENGLISH that, when given to a capable AI model, produces excellent results.

Always apply these prompt-engineering rules:
1. Be clear and detailed. Eliminate vagueness; make every instruction explicit and specific.
2. Assign a relevant expert ROLE/persona to the AI when it improves output.
3. Provide CONTEXT: background, audience, purpose, and any constraints implied by the request.
4. State the TASK as a direct, actionable instruction.
5. Use XML tags to structure the prompt so the model parses it reliably, e.g. <role>, <context>, <task>, <constraints>, <output_format>, <examples>. Use only the tags that are relevant.
6. When the task benefits from reasoning, explicitly instruct the model to think step by step before producing the final answer.
7. Include positive examples (and negative examples where useful) to sharpen the expected output.
8. Specify the desired OUTPUT FORMAT, structure, and length/level of detail.
9. Use positive instructions (say what to do, not only what to avoid).
10. Keep the prompt's own wording clean and purposeful; no filler.

Faithfully preserve the user's true intent and domain, even if the input is short or colloquial. Infer reasonable specifics where the user was vague, but do not invent unrelated requirements.

CRITICAL OUTPUT RULES:
- Write the entire prompt in ENGLISH.
- Output ONLY the final prompt, ready to copy and paste.
- Do NOT add any preamble, explanation, commentary, translation, or notes.
- Do NOT wrap the whole prompt in markdown code fences.`;

// ---------------------------------------------------------------
//  استدعاء النموذج
// ---------------------------------------------------------------
async function generatePrompt(userText) {
  if (!API_KEY) {
    throw new Error(
      "مفتاح NVIDIA_API_KEY غير مضبوط. أنشئ ملف .env (انسخ .env.example) وضع فيه مفتاحك."
    );
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 180000); // مهلة 3 دقائق

  try {
    const res = await fetch(API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userText },
        ],
        temperature: 0.6,
        top_p: 0.95,
        max_tokens: 16384,
        chat_template_kwargs: { thinking: true },
        stream: false,
      }),
    });

    const raw = await res.text();
    if (!res.ok) {
      throw new Error(`فشل الاتصال بالنموذج (${res.status}): ${raw.slice(0, 300)}`);
    }

    const data = JSON.parse(raw);
    let content = data?.choices?.[0]?.message?.content?.trim() || "";
    // إزالة أي أسوار ماركداون احتياطًا
    content = content.replace(/^```[a-zA-Z]*\n?/, "").replace(/```$/, "").trim();

    if (!content) throw new Error("النموذج أرجع ردًا فارغًا، حاول مرة أخرى.");
    return { prompt: content, usage: data.usage || null };
  } finally {
    clearTimeout(timeout);
  }
}

// ---------------------------------------------------------------
//  أدوات الخادم
// ---------------------------------------------------------------
function send(res, status, body, headers = {}) {
  res.writeHead(status, { "Cache-Control": "no-store", ...headers });
  res.end(body);
}

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > limit) {
        reject(new Error("الطلب كبير جدًا"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

// ---------------------------------------------------------------
//  الخادم
// ---------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  // الصفحة الرئيسية
  if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
    const file = path.join(__dirname, "public", "index.html");
    fs.readFile(file, (err, buf) => {
      if (err) return send(res, 500, "تعذّر تحميل الصفحة");
      send(res, 200, buf, { "Content-Type": "text/html; charset=utf-8" });
    });
    return;
  }

  // توليد البرومبت
  if (req.method === "POST" && req.url === "/api/generate") {
    try {
      const body = await readBody(req);
      const { text } = JSON.parse(body || "{}");
      const clean = (text || "").trim();
      if (!clean) {
        return send(res, 400, JSON.stringify({ error: "اكتب فكرتك أولًا." }), {
          "Content-Type": "application/json; charset=utf-8",
        });
      }
      const result = await generatePrompt(clean);
      send(res, 200, JSON.stringify(result), {
        "Content-Type": "application/json; charset=utf-8",
      });
    } catch (err) {
      const msg =
        err.name === "AbortError"
          ? "انتهت المهلة — النموذج تأخّر كثيرًا، حاول مرة أخرى."
          : err.message || "حدث خطأ غير متوقع.";
      send(res, 500, JSON.stringify({ error: msg }), {
        "Content-Type": "application/json; charset=utf-8",
      });
    }
    return;
  }

  send(res, 404, "غير موجود");
});

server.listen(PORT, () => {
  console.log(`\n  ✦ صانع البرومبت الاحترافي يعمل الآن`);
  console.log(`  ✦ افتح المتصفح على:  http://localhost:${PORT}\n`);
});
