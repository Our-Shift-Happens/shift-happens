// Builds the "Demo & Report" deck as report/Shift-Happens-Demo-and-Report.pdf.
// The diagrams come from the Mermaid blocks of docs/*.md, so the deck always
// shows the current design. The tables come from the Markdown tables of the docs.
// Usage: node scripts/build-report.mjs [--png <dir>]   (--png also saves one PNG per slide)
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import puppeteer from 'puppeteer';
import { renderMermaid } from '@mermaid-js/mermaid-cli';

const root = path.resolve(import.meta.dirname, '..');
const outDir = path.join(root, 'report');
const pngDir = process.argv.includes('--png') ? process.argv[process.argv.indexOf('--png') + 1] : null;

const REPO = 'https://github.com/Our-Shift-Happens/shift-happens';
const blob = (file) => `${REPO}/blob/main/docs/${file}`;
const SWAGGER = `https://editor.swagger.io/?url=https://raw.githubusercontent.com/Our-Shift-Happens/shift-happens/refs/heads/main/docs/api/openapi.yaml`;

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ---------- sources from the docs ----------
const cache = new Map();
async function doc(file) {
  if (!cache.has(file)) cache.set(file, (await readFile(path.join(root, 'docs', file), 'utf8')).split('\n'));
  return cache.get(file);
}

async function mermaidBlock(file, index) {
  const lines = await doc(file);
  let n = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== '```mermaid') continue;
    let end = i + 1;
    while (lines[end].trim() !== '```') end++;
    if (n++ === index) return lines.slice(i + 1, end).join('\n');
    i = end;
  }
  throw new Error(`No Mermaid block ${index} in ${file}`);
}

const plain = (s) =>
  s
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`/g, '')
    .replace(/\*\*/g, '')
    .trim();

// Returns { head, rows } of the Markdown table rows whose first cell is in `ids`.
async function tableRows(file, ids, cols) {
  const lines = await doc(file);
  const out = [];
  let head = null;
  for (const line of lines) {
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    if (ids.some((id) => cells[0] === id)) out.push(cols.map((c) => plain(cells[c] ?? '')));
    else if (cells[0] === 'ID' && !head && cells.length > Math.max(...cols)) head = cols.map((c) => cells[c]);
  }
  return { head, rows: out };
}

function htmlTable({ head, rows }, widths) {
  const colgroup = widths ? `<colgroup>${widths.map((w) => `<col style="width:${w}">`).join('')}</colgroup>` : '';
  return `<table>${colgroup}<thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows
    .map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`)
    .join('')}</tbody></table>`;
}

// ---------- Mermaid rendering ----------
const browser = await puppeteer.launch({
  headless: 'shell',
  args: process.env.CI ? ['--no-sandbox', '--disable-setuid-sandbox'] : [],
});

// Diagrams are embedded as PNG images. Inline SVG labels can clip, because the
// text is measured with the fonts of the rendering page, not of the slide.
async function svg(file, index, transform = (d) => d) {
  const { data } = await renderMermaid(browser, transform(await mermaidBlock(file, index)), 'png', {
    backgroundColor: 'white',
    viewport: { width: 1800, height: 1000, deviceScaleFactor: 2 },
  });
  return `<img alt="diagram" src="data:image/png;base64,${Buffer.from(data).toString('base64')}">`;
}

const diagrams = {
  container: await svg('02-architecture.md', 1),
  context: await svg('02-architecture.md', 0),
  cs2: await svg('04-concurrency.md', 5),
  er: await svg('05-data-model.md', 1, (d) => d.replace(/^erDiagram/, 'erDiagram\n  direction LR')),
  cid: await svg('06-resiliency-model.md', 0, (d) =>
    d
      .replace(/<br\/>\d+ ms/g, '')
      .replace(/<br\/>\d+ s, breaker/g, '<br/>breaker')
      .replace(/<br\/>lock wait 2 s/g, '')
      .replace(/I-6 5 s<br\/>/g, 'I-6 ')),
  dfd: await svg('07-security-model.md', 1),
  // A wide layout fits a slide better than the tall one of the document.
  infra: await svg('08-deployment-model.md', 0, (d) => d.replace(/^flowchart TB/, 'flowchart LR')),
  funnel: await svg('09-analytics-model.md', 1),
};

const analyticsTable = await tableRows('09-analytics-model.md', ['M-03', 'M-09', 'M-11', 'M-12'], [0, 1, 2, 4, 7]);
analyticsTable.head = ['ID', 'Metric', 'Definition', 'Dimensions', 'Requirements'];
const opsTable = await tableRows('10-monitoring-alerting-model.md', ['O-01', 'O-07', 'O-09', 'O-10'], [0, 1, 2, 3, 5]);
opsTable.head = ['ID', 'Metric', 'Dimensions', 'Infrastructure resource', 'Interval'];
const alertTable = await tableRows('10-monitoring-alerting-model.md', ['A-01', 'A-04', 'A-06', 'A-14'], [0, 1, 2, 4, 5]);
alertTable.head = ['ID', 'Metric', 'Condition (min or max)', 'Type', 'Severity'];

// ---------- slides ----------
const link = (url) => `<div class="link">${esc(url)}</div>`;
const learn = (items) =>
  `<div class="learn"><div class="learn-title">Чого навчились</div><ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul></div>`;
const note = (concl, items) =>
  `<div class="note"><p class="concl"><b>Висновок:</b> ${concl}</p>${learn(items)}</div>`;
const slides = [];
const add = (html, cls = '') => slides.push(`<section class="slide ${cls}">${html}</section>`);

add(
  `<div class="cover">
    <h1>Shift Happens: Demo &amp; Report</h1>
    <p class="sub">Команда Shift Happens</p>
    <p class="sub small">Факультет прикладної математики та інформатики<br>ЛНУ ім. Івана Франка, 2026</p>
  </div>`,
  'cover-slide',
);

add(`<h1>Зміст</h1><ol class="toc">${[
  'GitHub Repo',
  'Teams channel',
  'Опис продукту',
  'Архітектура',
  'Error Handling design',
  'Concurrency Pattern usage',
  'Data model',
  'Resilience model',
  'Security model',
  'Deployment model',
  'Analytics model',
  'Monitoring &amp; alerting model',
  'Що вже працює: перевірка документації в CI',
]
  .map((t) => `<li>${t}</li>`)
  .join('')}</ol>`);

add(`<h1>GitHub Repo &amp; Teams channel</h1>
  <p>Shift Happens — це вебплатформа, де менеджери публікують розклад змін, а працівники самі беруть вільні зміни, міняються ними й підміняють одне одного. Система стежить за правилами, щоб ніхто не опинився на двох змінах одночасно чи без належного відпочинку.</p>
  <p>Назва команди в Teams — <b>team_ShiftHappens</b></p>
  ${link(REPO)}`);

add(`<h1>Опис продукту</h1>
  <p>Ми описали, що саме має робити продукт: хто ним користується (3 ролі та 4 системні учасники), що кожен хоче зробити і які є обмеження. У SRS є діаграма юзкейсів, вимоги з критеріями приймання, вхід через Cognito з обов'язковим MFA для адмінів, UML-діаграми та матриця трасування.</p>
  <p class="concl"><b>Висновок:</b> вийшло 18 функціональних і 9 нефункціональних вимог. Найважливіші з них: API відповідає за 300 мс на читання і 500 мс на запис при 200 запитах за секунду, доступність 99,9 %, жодних подвійних бронювань змін і повна ізоляція даних між компаніями.</p>
  ${link(blob('01-srs.md'))}
  ${learn([
    'Вимога корисна лише тоді, коли її можна перевірити, тому до кожної ми дописали критерії приймання.',
    'Ролі, вхід і MFA краще продумувати одразу, а не додавати наприкінці.',
  ])}`);

add(`<h1>Архітектура</h1>
  <p>Ми вирішили, з чого складатиметься система і чому саме так: Angular-застосунок і п'ять NestJS-сервісів на Amazon EKS, а всі запити проходять через один шлюз. Рішення та відкинуті альтернативи записані в ADR.</p>
  <p class="concl"><b>Висновок:</b> кожен сервіс має власну базу даних і спілкується з іншими через Kafka. Усі найважливіші правила (місткість зміни, перетин змін, трудові норми) перевіряє один сервіс в одній транзакції, тому подвійне бронювання неможливе.</p>
  ${link(blob('02-architecture.md'))}
  ${learn([
    'Сервіси краще різати за змістом (хто за що відповідає), а не за таблицями, а суворі правила тримати в одному місці.',
    'ADR допомагає не забути, чому ми відмовилися від моноліту та event sourcing.',
  ])}`);

add(`<h1>Архітектура</h1>
  <p class="cap">Контейнерна діаграма: Angular SPA, шлюз, 5 сервісів на EKS, база на кожен сервіс, Kafka, Redis і Cognito.</p>
  <div class="diagram">${diagrams.container}</div>`);

add(`<h1>Архітектура</h1>
  <p class="cap">Контекст системи (C4): хто користується продуктом і з якими зовнішніми сервісами він працює.</p>
  <div class="diagram">${diagrams.context}</div>`);

add(`<h1>Error Handling design</h1>
  <p>Для 12 методів API ми продумали, що повертається і при успіху, і при помилках (400, 401, 403, 404, 409, 422, 429, 503). Для кожної помилки є приклад відповіді та опис того, що має зробити клієнт. Специфікацію в OpenAPI 3.1 ми написали ще до коду, а CI її перевіряє.</p>
  <p class="concl"><b>Висновок:</b> усі помилки мають однаковий формат (RFC 9457) з кодом і <code>traceId</code>, за яким легко знайти запит у логах. У каталозі 43 коди помилок, є правила для rate limiting, безпечних повторів через <code>Idempotency-Key</code> і готовий HTTP interceptor для Angular.</p>
  ${link(blob('03-error-handling.md'))}
  ${link(SWAGGER)}
  ${learn([
    'Єдиний формат помилок дуже спрощує життя клієнту, а реакція на помилку — така ж частина API, як і сама відповідь.',
    'Коли специфікацію перевіряє лінтер, приклади в ній не розходяться зі схемою.',
  ])}`);

add(`<h1>Error Handling design</h1>
  <p class="cap">Приклад: менеджер схвалює обмін, але після нього в працівника лишилось би 8 годин відпочинку замість 11 (422).</p>
  <div class="two">
    <pre>HTTP/1.1 422 Unprocessable Content
Content-Type: application/problem+json

{
  "type": ".../problems/labor-rule-violation",
  "title": "Labor rule violation",
  "status": 422,
  "detail": "The trade breaks 1 labor rule.
             You can approve it with an override.",
  "instance": "/api/v1/trade-requests/…/decision",
  "code": "LABOR_RULE_VIOLATION",
  "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
  "violations": [{ "rule": "MIN_REST",
    "limit": 11, "actual": 8, "unit": "HOURS" }],
  "overridable": true
}</pre>
    <div>
      <h3>Що робить клієнт</h3>
      <ol class="small-list">
        <li>SPA дивиться на <code>code</code> і відкриває діалог про порушення трудових правил.</li>
        <li>Для кожного порушення показує окремий рядок: «відпочинок 8 год, а за правилами треба 11».</li>
        <li>Оскільки <code>overridable = true</code>, менеджер усе одно може схвалити: натискає «Approve with override» і пише причину (10–500 символів).</li>
        <li>Запит надсилається ще раз із <code>override.reason</code>, а сервер записує це в audit log.</li>
      </ol>
    </div>
  </div>`);

add(`<h1>Concurrency Pattern usage</h1>
  <p>Ми розібрали 6 ситуацій, коли щось може піти не так через одночасні дії багатьох людей, і для кожної обрали патерн:</p>
  <table class="plain"><tbody>
    <tr><td>CS-1. Двоє беруть останній вільний слот</td><td>Pessimistic locking (<code>SELECT … FOR UPDATE</code> у фіксованому порядку) + exclusion constraint</td></tr>
    <tr><td>CS-2. Двоє менеджерів редагують один розклад</td><td>Optimistic concurrency (колонка <code>version</code>)</td></tr>
    <tr><td>CS-3. Обмін змінами між сервісами</td><td>Orchestrated saga, semantic lock, compensating actions</td></tr>
    <tr><td>CS-4. Повторний POST, коли відповідь не дійшла</td><td>Idempotency key (Redis <code>SET NX</code> + збережена відповідь)</td></tr>
    <tr><td>CS-5. Публікація розкладу і сповіщення 200 працівників</td><td>Transactional outbox, competing consumers, idempotent consumer, dead-letter</td></tr>
    <tr><td>CS-6. Фонові завдання рівно один раз на N реплік</td><td>Leader election (Kubernetes Lease) + fencing token</td></tr>
  </tbody></table>
  <p class="concl"><b>Висновок:</b> ці шість сценаріїв закривають головні ризики. Не можна перевищити місткість зміни чи записати людину на дві зміни одночасно, запит не виконається двічі, подія не загубиться, а фонове завдання не запуститься в двох місцях.</p>
  ${link(blob('04-concurrency.md'))}
  ${learn([
    'Перевірки в коді замало: коли два запити приходять разом, інваріанти ламаються, тож потрібні ще й блокування та обмеження в базі.',
    'Між сервісами транзакції немає, тому ми використовуємо saga, outbox і обробники, які безпечно повторюються.',
  ])}`);

add(`<h1>Concurrency Pattern usage</h1>
  <p class="cap">Приклад: CS-2 — двоє менеджерів одночасно редагують один розклад (optimistic concurrency, 409 VERSION_CONFLICT).</p>
  <div class="diagram">${diagrams.cs2}</div>`);

add(`<h1>Data model</h1>
  <p>Ми спроєктували, як зберігаються дані: ER-діаграми для п'яти баз (по одній на сервіс), опис таблиць, політика зберігання даних і правила узгодженості (consistency, consensus, batching, streaming).</p>
  <p class="concl"><b>Висновок:</b> разом 60 таблиць у 5 PostgreSQL-базах (50 з них видно на ER-діаграмах) і 7 класів даних, кожен зі своїм терміном зберігання. Для місць на зміні та призначень потрібна сувора узгодженість (ACID), а для сповіщень і аналітики достатньо, щоб дані підтягувалися за кілька секунд. Consensus забезпечують керовані сервіси AWS і Kubernetes Lease, batching — outbox relay та нічні rollup, streaming — події в Kafka.</p>
  ${link(blob('05-data-model.md'))}
  ${learn([
    'Рівень узгодженості обирають для кожних даних окремо: сувора там, де є інваріант, м\'якша там, де можна трохи зачекати. Кожен вибір чимось коштує.',
    'Строки зберігання й анонімізацію краще закладати разом зі схемою, а не потім.',
  ])}`);

add(`<h1>Data model</h1>
  <p class="cap">ER-діаграма scheduling_db: розклади, зміни й призначення.</p>
  <div class="diagram">${diagrams.er}</div>`);

add(`<h1>Resilience model</h1>
  <p>Ми подумали наперед, що зламається і що тоді побачить користувач. Намалювали діаграму взаємодій компонентів (CID) і заповнили RMA workbook: для кожної відмови є причина, наслідки, ризик, спосіб її помітити, чим пом'якшити і як відновитися.</p>
  <p class="concl"><b>Висновок:</b> розібрали 6 взаємодій і 18 відмов (по 3 на кожну). Після заходів високих ризиків не лишилось, 13 середніх і 5 низьких. Захищаємось circuit breakers, outbox перед Kafka, окремими пулами з'єднань і load shedding на шлюзі. Цілі: не втратити дані при падінні зони (RPO 0), при помилці оператора втратити не більше 5 хвилин, доступність 99,9 %. Є 8 тестів відмов та інструкції відновлення.</p>
  ${link(blob('06-resiliency-model.md'))}
  ${learn([
    'Відмови краще розбирати до коду: що зламається, як ми це побачимо і що відчує користувач.',
    'Повтори запитів мають бути безпечними (ідемпотентність), інакше вони самі стають причиною аварії.',
  ])}`);

add(`<h1>Resilience model</h1>
  <p class="cap">CID-діаграма: 6 ключових взаємодій (I-1…I-6) і захист кожної з них.</p>
  <div class="diagram noted">${diagrams.cid}</div>
  ${note('головні ризики — залежності між сервісами та канал подій. Їх закрили circuit breakers, outbox і запасні сценарії: наприклад, без Redis шлюз ходить напряму в Organization service.', ['Діаграма взаємодій одразу показує, де потрібен захист, і з неї природно виводяться відмови для RMA.'])}`);

add(`<h1>Security model</h1>
  <p>Ми подивилися на систему очима зловмисника: намалювали DFD із межами довіри, виписали активи й типи атакуючих та пройшли потоки за методом STRIDE.</p>
  <p class="concl"><b>Висновок:</b> взяли 3 ключові флоу (вхід і запити до API, обмін змінами зі схваленням менеджера, запрошення й деактивація) та 5 меж довіри. Знайшли 29 загроз: 3 критичні, 20 високих, 5 середніх і 1 низьку, усі 6 категорій STRIDE покрито. Для 10 найкритичніших є конкретні заходи, перевірка й залишковий ризик: MFA для адмінів, строгий CSP, ізоляція даних компаній у БД, перевірка прав на кожен об'єкт, захист від SSRF, токени запрошень (зберігаємо лише хеш) і швидке закриття доступу після деактивації. Окремо вирішили: у v1 токени лишаються в пам'яті браузера, а mTLS додамо після першого релізу.</p>
  ${link(blob('07-security-model.md'))}
  ${learn([
    'STRIDE на DFD допомагає знайти загрози саме там, де дані перетинають межі довіри, а ранжування за ризиком — вибрати з 29 загроз головні 10.',
    'Частина рішень — компроміс (токени в браузері чи BFF), тому поруч завжди записуємо залишковий ризик.',
  ])}`);

add(`<h1>Security model</h1>
  <p class="cap">Приклад DFD-діаграми: обмін змінами зі схваленням менеджера (Flow 2).</p>
  <div class="diagram">${diagrams.dfd}</div>`);

add(`<h1>Deployment model</h1>
  <p>Ми визначили, де й на чому працює система: інфраструктурна діаграма в AWS (регіон eu-central-1, 3 зони доступності), типи ресурсів і навіщо кожен, мережа (public / application / data), навантаження в Kubernetes, доступи, шифрування, середовища та пайплайн доставки.</p>
  <p class="concl"><b>Висновок:</b> усі сховища (RDS, MSK, ElastiCache) стоять у приватних підмережах без виходу в інтернет. Перед ними CloudFront із WAF, а сервіси працюють на Amazon EKS і масштабуються автоматично. Інфраструктуру описуємо кодом (Terraform), деплоїмо через GitHub Actions і Helm у 3 акаунти AWS: dev, staging і prod. Копії бекапів лежать в eu-west-1, а production коштуватиме орієнтовно 2 800–3 450 USD на місяць.</p>
  ${link(blob('08-deployment-model.md'))}
  ${learn([
    'Мережу ділимо на шари й відкриваємо лише ті з\'єднання, які справді потрібні.',
    'Інфраструктура як код і однакові образи в усіх середовищах роблять розгортання відтворюваним, а вартість — теж частина архітектурного рішення.',
  ])}`);

add(`<h1>Deployment model</h1>
  <p class="cap">Інфраструктурна діаграма (production).</p>
  <div class="diagram noted">${diagrams.infra}</div>
  ${note('робоча система живе в одному регіоні (eu-central-1) на 3 зонах доступності, а в eu-west-1 лежать лише копії бекапів. Дані лежать у приватних підмережах, а назовні дивляться лише CloudFront із WAF і балансувальник.', ['Діаграма з типами ресурсів допомагає одразу побачити, що і де стоїть, і оцінити вартість.'])}`);

add(`<h1>Analytics model</h1>
  <p>Ми визначили, які цифри покажуть, чи продукт справді допомагає: метрики з формулою, одиницями, вимірами й джерелом, пов'язані з вимогами, а також воронки, які показують, де користувачі «відпадають».</p>
  <p class="concl"><b>Висновок:</b> 16 метрик (15 основних і 1 додаткова) та 3 воронки по 4 кроки: від публікації розкладу до закритої зміни, шлях запиту на обмін (створено → прийнято колегою → схвалено менеджером → виконано) і знайомство нового учасника з продуктом. Для кожного місця відпадання описали ймовірну причину і що з цим робити.</p>
  ${link(blob('09-analytics-model.md'))}
  ${learn([
    'Метрика без чіткого визначення, джерела й вимірів майже безкорисна, тому кожну ми пов\'язали з вимогою.',
    'Воронки показують, де користувачі зупиняються, а деякі метрики (відхилені спроби) з подій не взяти — для них потрібні окремі лічильники.',
  ])}`);

add(`<h1>Analytics model</h1>
  <p class="cap">Приклад із таблиці метрик і воронка запиту на обмін (цифри ілюстративні).</p>
  ${htmlTable(analyticsTable, ['6%', '16%', '40%', '22%', '16%'])}
  <div class="diagram short">${diagrams.funnel}</div>`);

add(`<h1>Monitoring &amp; alerting model</h1>
  <p>Ми описали, як дізнаємося, що з системою щось не так: операційні метрики з прив'язкою до ресурсів, способи їх збору, правила алертів (з мінімальними й максимальними порогами, типом і критичністю) та плани дій для найгостріших інцидентів.</p>
  <p class="concl"><b>Висновок:</b> 18 метрик збираємо через OpenTelemetry → ADOT → CloudWatch, а також Container Insights, X-Ray і Synthetics. <code>traceId</code> є в логах і відповідях, а токенів і паролів у логах немає. 15 правил алертів мають рівні P1, P2 і P3, є й алерт за швидкістю вигорання бюджету помилок для SLO 99,9 %. Для 4 найгостріших ситуацій (API недоступне, події застрягли в outbox/Kafka/DLQ, проблема з базою, обмін завис в EXECUTING) є покрокові інструкції: як помітити, відновити й перевірити.</p>
  ${link(blob('10-monitoring-alerting-model.md'))}
  ${learn([
    'Алерт має вести до дії, тому в кожного є поріг, критичність і runbook.',
    'Алерти за burn rate для SLO хибно спрацьовують рідше, ніж прості пороги.',
  ])}`);

add(`<h1>Monitoring &amp; alerting model</h1>
  <p class="cap">Приклади з таблиць: операційні метрики та правила алертів.</p>
  ${htmlTable(opsTable, ['7%', '24%', '24%', '28%', '17%'])}
  <div style="height:14px"></div>
  ${htmlTable(alertTable, ['7%', '26%', '42%', '13%', '12%'])}`);

add(`<h1>Що вже працює: перевірка документації в CI</h1>
  <p>Робочого застосунку ще немає, ми на етапі дизайну. Але вже працює автоматична перевірка документації: на кожен pull request і push у <code>main</code> та <code>integration</code> GitHub Actions запускає <code>npm run docs:check</code>.</p>
  <table class="plain"><tbody>
    <tr><td>Markdown</td><td>markdownlint: стиль заголовків, таблиць і списків</td></tr>
    <tr><td>Посилання</td><td>remark-validate-links: відносні посилання й якорі між документами</td></tr>
    <tr><td>OpenAPI</td><td>Redocly lint: специфікація валідна, 4xx у форматі problem details, приклади відповідають схемам</td></tr>
    <tr><td>Діаграми</td><td>усі Mermaid-діаграми рендеряться тією ж версією Mermaid, що й на GitHub</td></tr>
  </tbody></table>
  <p class="concl"><b>Результат:</b> прямо в pull request видно зелену чи червону позначку, тож зламану діаграму або посилання помічаємо ще до злиття в <code>main</code>.</p>
  ${link(REPO + '/blob/main/.github/workflows/docs.yml')}
  ${learn(['Документація як код: ті самі review й CI, що й для коду, не дають їй розійтися з проєктом.'])}`);

// ---------- page ----------
const css = `
  @page { size: 1280px 720px; margin: 0; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #fff; }
  body { font-family: -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif; color: #1c2430; }
  .slide { width: 1280px; height: 720px; padding: 44px 64px 40px; page-break-after: always; break-after: page; position: relative; overflow: hidden; background: #fff; }
  .slide::before { content: ''; position: absolute; left: 0; top: 0; width: 14px; height: 100%; background: #1f3a5f; }
  .slide:nth-child(even)::before { background: #e8833a; }
  h1 { font-size: 40px; margin: 0 0 18px; color: #1f3a5f; letter-spacing: -0.5px; }
  h3 { margin: 0 0 10px; font-size: 22px; color: #1f3a5f; }
  p { font-size: 22px; line-height: 1.38; margin: 0 0 14px; }
  p.concl { font-size: 21px; }
  p.cap { font-size: 20px; color: #4a5565; margin-bottom: 8px; }
  code { font-family: 'SF Mono', Menlo, Consolas, monospace; font-size: 0.82em; background: #eef2f7; padding: 1px 5px; border-radius: 4px; }
  .learn { margin-top: 14px; border-left: 6px solid #e8833a; background: #fdf3ea; padding: 10px 18px 8px; border-radius: 0 8px 8px 0; }
  .learn-title { font-size: 18px; font-weight: 700; color: #b4571a; text-transform: uppercase; letter-spacing: 1px; margin-bottom: 4px; }
  .learn ul { margin: 0; padding-left: 22px; font-size: 19px; line-height: 1.35; }
  .learn li { margin-bottom: 3px; }
  .diagram.noted { bottom: 214px; }
  .note { position: absolute; left: 64px; right: 40px; bottom: 22px; }
  .note p.concl { font-size: 19px; margin: 0 0 6px; }
  .note .learn { margin-top: 0; }
  .link { font-family: 'SF Mono', Menlo, Consolas, monospace; font-size: 14px; color: #1a56a8; word-break: break-all; margin-top: 8px; }
  .cover-slide { display: flex; align-items: center; }
  .cover h1 { font-size: 64px; margin-bottom: 20px; }
  .cover .kicker { font-size: 20px; text-transform: uppercase; letter-spacing: 3px; color: #e8833a; margin-bottom: 14px; }
  .cover .sub { font-size: 28px; margin-bottom: 8px; }
  .cover .small { font-size: 20px; color: #4a5565; margin-top: 28px; }
  .toc { font-size: 26px; line-height: 1.6; columns: 2; column-gap: 60px; padding-left: 36px; }
  .diagram { position: absolute; left: 64px; right: 40px; top: 138px; bottom: 20px; display: flex; align-items: center; justify-content: center; }
  .diagram img { max-width: 100%; max-height: 100%; width: auto; height: auto; }
  .diagram.short { position: static; height: 210px; margin-top: 10px; }
  .diagram.short img { max-height: 210px; }
  .two { display: grid; grid-template-columns: 1.15fr 1fr; gap: 28px; margin-top: 4px; }
  pre { margin: 0; background: #f4f6f9; border: 1px solid #dde3ea; border-radius: 8px; padding: 16px 18px; font-size: 14.5px; line-height: 1.45; font-family: 'SF Mono', Menlo, Consolas, monospace; white-space: pre-wrap; }
  ol.small-list { font-size: 19px; line-height: 1.4; padding-left: 24px; margin: 0; }
  ol.small-list li { margin-bottom: 8px; }
  table { border-collapse: collapse; width: 100%; font-size: 14.5px; }
  th, td { border: 1px solid #c9d2dd; padding: 6px 9px; text-align: left; vertical-align: top; }
  th { background: #1f3a5f; color: #fff; font-weight: 600; }
  table.plain { font-size: 18px; margin-bottom: 14px; }
  table.plain td { padding: 7px 10px; }
  table.plain td:first-child { width: 42%; font-weight: 600; }
`;

const html = `<!doctype html><html lang="uk"><head><meta charset="utf-8"><title>Shift Happens: Demo &amp; Report</title><style>${css}</style></head><body>${slides.join('\n')}</body></html>`;

await mkdir(outDir, { recursive: true });
await writeFile(path.join(outDir, 'report.html'), html);

const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 720 });
await page.setContent(html, { waitUntil: 'load' });
if (pngDir) {
  await mkdir(pngDir, { recursive: true });
  const els = await page.$$('.slide');
  for (let i = 0; i < els.length; i++) {
    await els[i].screenshot({ path: path.join(pngDir, `slide-${String(i + 1).padStart(2, '0')}.png`) });
  }
}
await page.pdf({
  path: path.join(outDir, 'Shift-Happens-Demo-and-Report.pdf'),
  width: '1280px',
  height: '720px',
  printBackground: true,
  preferCSSPageSize: true,
});
await browser.close();
console.log(`Report: ${slides.length} slides -> report/Shift-Happens-Demo-and-Report.pdf`);
