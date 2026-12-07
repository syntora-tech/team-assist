// Усі тексти, які бачать користувачі бота, – лише тут, українською. Тире – коротке «–».
// Назва бота й організації – з branding(), тому залежні тексти – геттери або функції.

import { branding } from '../config/branding';

/** Запис «Що нового» (T29). */
export interface WhatsNewEntry {
  /** Задача, що дала можливість (`T23`): позначка «оголошено» в chat_announcements. */
  readonly id: string;
  readonly title: string;
  readonly text: string;
}

const whatsNewHeader = (): string => `🆕 Що нового в ${branding().botName}`;
const WHATS_NEW_FOOTER = 'Усе, що я вмію, – /help';

export const uk = {
  get privateOnly(): string {
    const { orgName } = branding();
    return orgName
      ? `Я працюю тільки в групі ${orgName}.`
      : 'Я працюю тільки у своїй робочій групі.';
  },
  alerts: {
    saveOnly: (chatId: number, problems: readonly string[]) =>
      `${branding().botName} у чаті ${chatId} працює в режимі «тільки збереження»: ${problems.join('; ')}.`,
    get pollingStopped(): string {
      return `${branding().botName} перестав отримувати оновлення від Telegram – перевірте логи.`;
    },
    chatRestored: (chatId: number) =>
      `${branding().botName} у чаті ${chatId} знову має всі права – перенесення працює.`,
    problems: {
      cannotDelete: 'бот не адмін з правом «Delete messages»',
      notForum: 'у групі вимкнено топіки',
      protectedContent: 'увімкнено «Restrict saving content»',
      unreachable: 'бот не може отримати дані чату',
    },
  },
  commands: {
    // Описи для меню команд (setMyCommands): до 256 символів.
    menu: {
      move: 'Перенести в інший топік: реплаєм на повідомлення /move',
      remind: 'Нагадати: /remind @user|me <коли> <що> або реплаєм /remind <коли>',
      todo: 'Мої відкриті нагадування, /todo all – усі',
      tz: 'Моя таймзона: /tz Europe/Lisbon',
      topics: 'Топіки бота і чи бачив він у них повідомлення',
      bot: 'Пауза пропозицій: /bot pause або /bot resume',
      help: 'Що вміє бот – з прикладами',
      delivery: 'Куди надсилати мої нагадування: /delivery dm або /delivery topic',
      digest: 'Ранковий дайджест у будні о 9:30: /digest on або /digest off',
    },
    adminOnly: 'Ця команда лише для адмінів групи',
    bot: {
      paused:
        'Пропозиції перенесення й автодетект нагадувань на паузі. /move і /remind працюють. Увімкнути – /bot resume',
      resumed: 'Пропозиції перенесення й автодетект нагадувань знову працюють',
      usage: 'Використання: /bot pause, /bot resume або /bot summary off|on',
      summaryOn: "Тижневий підсумок увімкнено: щоп'ятниці о 17:00 у «Плани й звіти»",
      summaryOff: 'Тижневий підсумок вимкнено. Увімкнути – /bot summary on',
    },
    topics: {
      header: 'Топіки з config/topics.yaml:',
      empty: 'Для цієї групи в config/topics.yaml немає топіків',
      line: (t: {
        key: string;
        name: string;
        threadId: string | null;
        llmExcluded: boolean;
        seen: boolean;
      }): string =>
        [
          `• ${t.key} – ${t.name}`,
          `thread_id: ${t.threadId ?? 'null (General)'}`,
          `llm_excluded: ${t.llmExcluded ? 'так' : 'ні'}`,
          ...(t.seen ? [] : ['не бачив жодного повідомлення з цим thread_id']),
        ].join(', '),
    },
    tz: {
      current: (zone: string): string => `Ваша таймзона: ${zone}. Змінити – /tz Europe/Lisbon`,
      defaultZone: (zone: string): string =>
        `Ви ще не задали таймзону, тож використовую ${zone}. Задати – /tz Europe/Lisbon`,
      set: (zone: string): string => `Таймзону змінено на ${zone}`,
      invalid: 'Не знаю такої таймзони. Вкажіть назву IANA, наприклад /tz Europe/Lisbon',
    },
    /** /delivery dm|topic (T23): куди доставляти нагадування, де людина виконавець. */
    delivery: {
      current: (dm: boolean): string =>
        dm
          ? 'Нагадування приходять вам в особисті. Змінити – /delivery topic'
          : 'Нагадування приходять у топік, де їх поставили. Змінити – /delivery dm',
      setDm: 'Готово: нагадування приходитимуть вам в особисті',
      setTopic: 'Готово: нагадування приходитимуть у топік, де їх поставили',
      /** Додається до відповіді, коли обрано dm, а /start у приваті людина ще не писала. */
      needStart: (bot: string | null): string =>
        `Щоб це працювало, напишіть мені /start в особисті${bot === null ? '' : ` (@${bot})`} – доти надсилатиму в топік.`,
      usage:
        'Формат: /delivery dm – в особисті, /delivery topic – у топік, /delivery – показати поточне',
    },
    /** /digest on|off (T24): ранковий дайджест в особисті, для себе. */
    digest: {
      current: (on: boolean): string =>
        on
          ? 'Ранковий дайджест увімкнено: щобудня о 9:30 у вашій зоні – в особисті. Вимкнути – /digest off'
          : 'Ранковий дайджест вимкнено. Увімкнути – /digest on',
      setOn: 'Готово: щобудня о 9:30 у вашій зоні надсилатиму в особисті нагадування на сьогодні',
      setOff: 'Готово: ранковий дайджест вимкнено',
      /** Додається до відповіді, коли дайджест увімкнено, а /start у приваті людина ще не писала. */
      needStart: (bot: string | null): string =>
        `Щоб він приходив, напишіть мені /start в особисті${bot === null ? '' : ` (@${bot})`}.`,
      usage: 'Формат: /digest on – увімкнути, /digest off – вимкнути, /digest – показати поточне',
    },
    /** /start у приваті від людини з групи (T23). */
    start:
      'Привіт! Тепер можу надсилати вам нагадування в особисті. Увімкнути – /delivery dm (у групі або тут), повернути в топік – /delivery topic.',
  },
  /**
   * /help (T20) – той самий текст адмін закріплює в General. Без parse_mode.
   * Блок для адмінів – лише адмінам групи (у приваті – ще й з ADMIN_TG_IDS).
   */
  help: (admin: boolean): string =>
    [
      `${branding().botName} – що я вмію`,
      '',
      '↪️ Перенесення між топіками',
      'Якщо повідомлення схоже на інший топік, пропоную кнопку «Перенести в …» – натиснути може автор або адмін.',
      'Вручну: відповідайте на повідомлення командою /move і виберіть топік.',
      '',
      '⏰ Нагадування',
      '/remind @olena завтра о 10:00 надіслати договір',
      '/remind me 05.12 15:00 оплатити рахунок',
      'Реплаєм на повідомлення: /remind завтра о 10:00',
      'Або звичайним повідомленням: нагадай мені завтра о 10 подзвонити клієнту',
      '',
      '🤝 Автонагадування',
      'Пообіцяли щось із часом («завтра до 18:00 скину КП») чи домовилися про синк («синканемося завтра о 15») – запропоную нагадування кнопками [Так] / [Ні].',
      '',
      '📋 /todo – мої відкриті нагадування, /todo all – усі',
      '🌍 /tz Europe/Lisbon – моя таймзона, /tz – показати поточну',
      '📬 /delivery dm – мої нагадування в особисті (спершу напишіть мені /start), /delivery topic – у топік',
      '🌅 /digest on – щобудня о 9:30 в особисті нагадування на сьогодні, /digest off – вимкнути',
      '',
      '🔁 Повторювані нагадування',
      '/remind щопонеділка о 10 планування тижня',
      'нагадай мені кожного 1-го числа о 10 виставити рахунки',
      'Нагадую щоразу, поки не натиснете «Скасувати серію» під нагадуванням.',
      ...(admin
        ? [
            '',
            '🔧 Для адмінів',
            '/bot pause – пауза пропозицій перенесення й автонагадувань, /bot resume – увімкнути',
            "/bot summary off – вимкнути тижневий підсумок у «Плани й звіти» (щоп'ятниці о 17:00), /bot summary on – увімкнути",
            '/topics – топіки бота і чи бачив він у них повідомлення',
            '/stats – метрики за 7 днів (у приваті з ботом)',
          ]
        : []),
    ].join('\n'),
  /**
   * Вступ (T20.1): один раз на чат у General, коли бота додали в групу. Без parse_mode.
   */
  get intro(): string {
    return [
      `👋 Привіт, я ${branding().botName} – бот-помічник цієї групи.`,
      'Навіщо я тут: щоб розмови лежали у своїх топіках, а домовленості не губилися.',
      '',
      '↪️ Підказую топік: якщо повідомлення про продажі опинилося в General, тихо запропоную «Перенести в Продажі». Без кнопки нічого не переношу.',
      '',
      '⏰ Нагадую: «нагадай мені завтра о 10 надіслати договір» або /remind @olena 05.12 15:00 оплатити рахунок.',
      '',
      '🤝 Ловлю обіцянки: «завтра до 18:00 скину КП» – запропоную нагадування [Так] / [Ні].',
      'Синк із колегою («@olena сінканемося о 15?») – поставлю нагадування обом після її «ок» чи 👍.',
      '',
      '⚙️ Як керувати: /help – усе з прикладами, /todo – мої нагадування, /tz – таймзона, якщо ви не в Києві. Заважаю – адмін пише /bot pause.',
    ].join('\n');
  },
  /**
   * «Що нового» (T29): одне повідомлення в General після оновлення з записами, яких у чаті ще
   * не оголошували. Кожна задача з новою для людей можливістю додає сюди запис у тому ж PR:
   * `id` – задача, `text` – 2–4 речення простими словами і 1–2 приклади. Без parse_mode.
   * Записи не видаляються, `id` не змінюється: `id` – позначка «вже оголошено».
   */
  get whatsNewHeader(): string {
    return whatsNewHeader();
  },
  whatsNewFooter: WHATS_NEW_FOOTER,
  whatsNew: [
    {
      id: 'T23',
      title: '📬 Нагадування в особисті',
      text: 'Щоб нагадування не губилися в топіках, напишіть мені /start в особисті, а в групі – /delivery dm. Приклад: «/remind me завтра о 10 скинути КП» – завтра о 10:00 нагадування прийде вам в особисті з посиланням на повідомлення. Повернути в топік – /delivery topic.',
    },
    {
      id: 'T24',
      title: '🌅 Ранковий дайджест',
      text: '/digest on – щобудня о 9:30 надсилаю в особисті, що у вас на сьогодні: нагадування і синки, які чекають згоди. Вимкнути – /digest off.',
    },
    {
      id: 'T25',
      title: '🔁 Повторювані нагадування',
      text: '«/remind щопонеділка о 10 планування тижня» або «нагадай мені кожного 1-го числа о 10 виставити рахунки» – нагадуватиму щоразу, поки не скасуєте серію кнопкою «Скасувати серію».',
    },
    {
      id: 'T26',
      title: '📊 Тижневий підсумок',
      text: "Щоп'ятниці о 17:00 пишу в «Плани й звіти», які домовленості тижня виконано, а які ще відкриті. Адмін може вимкнути – /bot summary off.",
    },
    {
      id: 'T28',
      title: '👥 Нагадати можна будь-кому з групи',
      text: 'Тепер я знаю адмінів і нових учасників, навіть якщо вони ще не писали. Якщо в людини немає @username – згадайте її через вибір зі списку учасників. Приклад: наберіть «/remind @», виберіть Олену зі списку і допишіть «завтра о 10 надіслати договір».',
    },
  ] as const satisfies readonly WhatsNewEntry[],
  /** Оголошення: заголовок, записи за порядком у списку, наприкінці – /help. */
  whatsNewMessage: (entries: readonly WhatsNewEntry[]): string =>
    [
      whatsNewHeader(),
      ...entries.flatMap((entry) => ['', entry.title, entry.text]),
      '',
      WHATS_NEW_FOOTER,
    ].join('\n'),
  /** Тихе привітання на перше повідомлення учасника в чаті (T20). */
  get greeting(): string {
    return `Вітаю в групі! Я ${branding().botName} – допомагаю тримати повідомлення у своїх топіках і нагадую про домовленості. Що я вмію – /help`;
  },
  suggestions: {
    /** Пропозиція перенести (FR-1). Без parse_mode – назва топіка як є. */
    text: (topic: string): string => `↪️ Схоже, це в ${topic}`,
    buttons: {
      move: (topic: string): string => `Перенести в ${topic}`,
      other: 'Інший топік ▾',
      dismiss: 'Залишити',
      back: '← Назад',
    },
    toasts: {
      notAllowed: 'Перенести може автор або адмін',
      alreadyHandled: 'Вже оброблено',
      dismissed: 'Залишаю тут',
      failed: 'Не вдалося – спробуйте ще раз за хвилину',
      moved: (topic: string): string => `Перенесено в ${topic}`,
      movedWithReplies: (topic: string): string =>
        `Перенесено в ${topic} – відповіді залишаються тут`,
      unknownTarget: 'Такого топіка немає в списку',
      sameTopic: 'Повідомлення вже в цьому топіку',
      gone: 'Повідомлення вже видалили',
    },
  },
  move: {
    /** Повідомлення бота з пропозицією після невдалого пересилання. */
    failed: 'Не вдалося перенести',
    /** Переслано, але оригінал лишився (видалення впало або старше за 47 год). */
    deleteManually: 'Переслано, оригінал видаліть вручну',
    /** Реплай на переслане в цільовому топіку. Без parse_mode – назва топіка як є. */
    note: (fromTopic: string): string => `↪️ перенесено з ${fromTopic}`,
    /** Назва джерела, якщо топіка вже немає в конфігу. */
    generalFallback: 'General',
    /** `/move` (T08): клавіатура з топіками. */
    choose: 'Куди перенести?',
    chooseWithReplies: (count: number): string =>
      `Куди перенести? Відповіді (${count}) залишаться тут`,
    cancel: 'Скасувати',
    replyRequired: 'Відповідайте командою /move на повідомлення, яке треба перенести',
    botMessage: 'Повідомлення ботів не переношу',
    serviceMessage: 'Сервісні повідомлення не переношу',
    noTargets: 'Немає інших топіків, куди можна перенести',
  },
  reminders: {
    unparsed: 'Не зміг розібрати час, спробуйте формат 05.12 10:00',
    past: 'Цей час уже минув – вкажіть момент у майбутньому',
    tooFar: 'Нагадати можна не пізніше ніж через рік',
    unknownUser: (username: string): string =>
      `Не знаю @${username} у цій групі. Я знаю лише тих, хто писав у групі або є адміном. ` +
      `Попросіть @${username} написати будь-що в одному з топіків або згадайте через вибір ` +
      `зі списку учасників (без @).`,
    usage:
      'Формат: /remind <@user|me> <коли> <що>, або реплаєм на повідомлення /remind <коли>. Повтор: /remind щопонеділка о 10 <що>',
    emptyReply: 'У повідомленні, на яке ви відповіли, немає тексту – напишіть /remind <коли> <що>',
    confirm: (who: string, when: string, zone: string, text: string): string =>
      `Нагадаю ${who} ${when} (${zone}): ${text}`,
    scheduled: (confirmation: string): string => `${confirmation}\n✓ Заплановано`,
    cancelled: (confirmation: string): string => `${confirmation}\n✗ Скасовано`,
    expired: (confirmation: string): string =>
      `${confirmation}\n✗ Скасовано – не підтверджено за 10 хв`,
    buttons: { ok: 'Ок', cancel: 'Скасувати' },
    /** Ранковий дайджест в особистих (T24), HTML. `text` – уже екранований, `link` – t.me/c/…. */
    digest: {
      title: (date: string): string => `🌅 Дайджест на ${date}`,
      todayHeader: 'Нагадування на сьогодні:',
      item: (when: string, text: string, link: string): string =>
        `• ${when} – ${text} (<a href="${link}">джерело</a>)`,
      syncsHeader: 'Синки, що чекають згоди:',
      more: (count: number): string => `…і ще ${count}`,
    },
    delivery: {
      /** `who` і `text` – уже екрановані для HTML. */
      text: (who: string, text: string): string => `⏰ ${who}, нагадування: ${text}`,
      repeat: (who: string, text: string): string => `🔁 ${who}, ще раз нагадую: ${text}`,
      late: (minutes: number): string => `(запізнено на ${minutes} хв)`,
      /**
       * Доставка в особисті (T23). `text`, `from` – уже екрановані для HTML, `link` – посилання
       * t.me/c/… на джерело.
       */
      dm: (text: string, from: string, link: string): string =>
        `⏰ Нагадування: ${text}\nВід: ${from}\n<a href="${link}">Відкрити в групі</a>`,
      dmRepeat: (text: string, from: string, link: string): string =>
        `🔁 Ще раз нагадую: ${text}\nВід: ${from}\n<a href="${link}">Відкрити в групі</a>`,
      /** Одноразова підказка під нагадуванням у топіку для тих, хто обрав /delivery dm без /start. */
      dmHint: (bot: string | null): string =>
        `💬 Щоб отримувати нагадування в особисті – напишіть мені /start${bot === null ? '' : ` (@${bot})`}`,
      done: (delivery: string): string => `${delivery}\n✓ готово`,
      snoozed: (delivery: string, when: string): string => `${delivery}\n⏰ Перенесено на ${when}`,
      buttons: {
        done: 'Готово',
        snooze15m: '+15 хв',
        snooze1h: '+1 год',
        today: 'Сьогодні 18:00',
        tomorrow: 'Завтра 10:00',
        monday: 'Пн 10:00',
      },
      toasts: {
        done: 'Готово',
        snoozed: (when: string): string => `Нагадаю ${when}`,
        notAllowed: 'Кнопки – лише для виконавця, автора нагадування й адмінів',
        tooLateToday: 'Вже після 18:00 – оберіть інший варіант',
      },
      /** Реплай на нагадування з новим часом (T21). */
      reply: {
        unparsed:
          'Не зрозумів час – напишіть, наприклад, «15:00», «через годину» або «завтра о 10»',
        past: 'Цей час уже минув – нагадування не перенесено',
        tooFar: 'Перенести можна не пізніше ніж на рік уперед',
        closed: 'Це нагадування вже закрите – переносити нічого',
        failed: 'Не вдалося перенести – спробуйте ще раз за хвилину',
      },
    },
    /** Повторювані нагадування (T25). */
    series: {
      /** «щопонеділка о 10:00»; `weekday` – 1 (пн) … 7 (нд). */
      weekly: (weekday: number, time: string): string =>
        `що${['понеділка', 'вівторка', 'середи', 'четверга', "п'ятниці", 'суботи', 'неділі'][weekday - 1] ?? ''} о ${time}`,
      /** «кожного 1-го числа о 10:00». */
      monthly: (day: number, time: string): string => `кожного ${day}-го числа о ${time}`,
      /** Позначка правила біля входження: «🔁 щопонеділка о 10:00». */
      mark: (rule: string): string => `🔁 ${rule}`,
      confirm: (who: string, rule: string, zone: string, next: string, text: string): string =>
        `🔁 Нагадуватиму ${who} ${rule} (${zone}): ${text}\nНайближче – ${next}`,
      invalid:
        'Не зрозумів правило повтору. Приклади: /remind щопонеділка о 10 звіт, /remind every пт 17:00 звіт, /remind кожного 1-го числа о 10 рахунки. Година – до 23:59, число – 1–31',
      buttons: { cancel: 'Скасувати серію' },
      toasts: {
        cancelled: 'Серію скасовано – нових нагадувань не буде',
        alreadyCancelled: 'Серію вже скасовано',
      },
    },
    toasts: {
      scheduled: 'Заплановано',
      cancelled: 'Скасовано',
      notAllowed: 'Підтвердити чи скасувати може лише автор нагадування',
      alreadyHandled: 'Вже оброблено',
      notFound: 'Нагадування не знайдено',
      failed: 'Не вдалося – спробуйте ще раз за хвилину',
    },
  },
  autoReminders: {
    /** «⏰ Нагадати @bohdan 26.11 10:00: написати QA Harbour?» */
    propose: (who: string, when: string, text: string): string =>
      `⏰ Нагадати ${who} ${when}: ${text}?`,
    /** Автор без /tz (T19): зона часу і підказка, як задати свою. */
    proposeWithZone: (who: string, when: string, zone: string, text: string): string =>
      `⏰ Нагадати ${who} ${when} (${zone}): ${text}?\nІнша таймзона – /tz Europe/…`,
    /** Текст нагадування для синку (T19): «синк з @marta». */
    sync: (who: string | null): string => (who === null ? 'синк' : `синк з ${who}`),
    expired: (proposal: string): string => `${proposal}\n✗ Скасовано – без відповіді за 2 год`,
    /** Після згоди другої людини (T19.2): «⏰ Нагадаю @a і @b 03.12 10:00: синк». */
    agreed: (who: string, when: string, text: string): string =>
      `⏰ Нагадаю ${who} ${when}: ${text}`,
    /** Учасники домовленості: «@a і @b», «@a, @b і @c». */
    people: (names: readonly string[]): string =>
      names.length <= 1
        ? (names[0] ?? '')
        : `${names.slice(0, -1).join(', ')} і ${names[names.length - 1] ?? ''}`,
    agreedToasts: { notAllowed: 'Скасувати може лише учасник домовленості' },
    buttons: { yes: 'Так', no: 'Ні', remind: '⏰ Нагадати', cancel: 'Скасувати' },
  },
  todo: {
    emptyMine: 'У вас немає відкритих нагадувань.',
    emptyAll: 'Відкритих нагадувань немає.',
    headerMine: 'Ваші відкриті нагадування:',
    headerAll: 'Усі відкриті нагадування:',
    /** Рядок списку; `n` – номер на сторінці, той самий, що на кнопках [✓ n] і [⏰ n] (T22). */
    line: (n: number, when: string, who: string, text: string, link: string): string =>
      `${n}. ${when} · ${who} · ${text} · ${link}`,
    /** Рядок входження серії (T25): правило після дати. */
    seriesLine: (
      n: number,
      when: string,
      rule: string,
      who: string,
      text: string,
      link: string,
    ): string => `${n}. ${when} ${rule} · ${who} · ${text} · ${link}`,
    page: (page: number, pages: number): string => `сторінка ${page} з ${pages}`,
    buttons: {
      done: (n: number): string => `✓ ${n}`,
      snooze: (n: number): string => `⏰ ${n}`,
      /** [Скасувати серію] для входження серії (T25). */
      cancelSeries: (n: number): string => `✗🔁 ${n}`,
      prev: '‹',
      next: '›',
      back: '← Назад',
    },
    toasts: {
      notYours: 'Гортати список може лише той, хто викликав /todo',
    },
  },
  /**
   * Тижневий підсумок (T26): щоп'ятниці о 17:00 у «Плани й звіти». Без parse_mode.
   * Рядок – виконавець, текст, посилання на джерело.
   */
  summary: {
    header: (from: string, to: string): string => `📋 Підсумок тижня (${from} – ${to})`,
    done: (count: number): string => `✅ Виконано (${count}):`,
    open: (count: number): string => `⏳ Відкрито (${count}):`,
    line: (who: string, text: string, link: string | null): string =>
      link === null ? `• ${who} – ${text}` : `• ${who} – ${text} – ${link}`,
    more: (count: number): string => `і ще ${count}`,
  },
  // Метрики T14: /stats для адмінів у приваті і pnpm report:metrics.
  metrics: {
    header: (days: number, since: string, until: string): string =>
      `Метрики за ${days} дн. (${since} – ${until}, UTC)`,
    suggestionsShown: (shown: number): string => `Пропозиції перенесення: показано ${shown}`,
    autoReminders: (proposed: number, confirmed: number, cancelled: number): string =>
      `Автонагадування: запропоновано ${proposed}, підтверджено ${confirmed}, скасовано ${cancelled}`,
    unprompted: (perDay: string, suggestions: number, autoReminders: number): string =>
      `Повідомлень бота без команди: ${perDay} на день (пропозиції ${suggestions}, автонагадування ${autoReminders})`,
    remindersDone: (done: number, delivered: number, share: string): string =>
      `Нагадування: done ${done} з ${delivered} доставлених – ${share}`,
    tokensHeader: 'Токени з llm_calls:',
    tokensColumns: ['мета', 'викликів', 'input', 'output', 'cache read'] as const,
    noTokens: 'Токени з llm_calls: викликів не було',
    ignoredUpdates: (count: number): string =>
      `Відкинуто оновлень поза топіками з конфігу з моменту старту: ${count}`,
  },
} as const;
