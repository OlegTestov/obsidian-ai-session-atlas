<div align="center">

<img src="https://github.com/OlegTestov/obsidian-ai-session-atlas/raw/main/docs/images/banner-ru.png" alt="AI Session Atlas: агенты Claude Code, Codex и OpenCode на одном экране; тот, что ждёт твоего решения, подсвечен" width="100%">

Потерял сессию, где агент чинил тот самый баг? Найди её за секунды. Следи за работающими агентами
Claude Code, Codex и OpenCode в живых карточках и отвечай им прямо из карточки, если они запущены
во вкладках терминала Atlas. Всё — в Obsidian на macOS.

**Установить:** в Obsidian, **Настройки → Сторонние плагины → Обзор** → «AI Session Atlas» → **Установить** → **Включить**

[Страница в каталоге](https://community.obsidian.md/plugins/session-atlas) ·
[Начать](#начать) ·
[Полное руководство](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/docs/guide.ru.md) ·
[English version](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/README.md)

macOS 12+ · Obsidian 1.8.7+ · локальный индекс · без аккаунта Atlas и телеметрии · MIT

</div>

![Поиск находит прошлую сессию и её сводку, «Открыть с помощью…» предлагает Claude Code или Codex, сессия открывается во вкладке Obsidian и появляется в «Активных», ты разрешаешь запрос другой сессии и пишешь в открытую (демо-данные)](https://github.com/OlegTestov/obsidian-ai-session-atlas/raw/main/docs/images/hero-ru.webp)

## Коротко о главном

![Пять блоков: воркспейс «Активных», поиск с открытой карточкой, расходы и лимиты, недельный ритм, вкладки агентов с почтой между ними (демо-данные)](https://github.com/OlegTestov/obsidian-ai-session-atlas/raw/main/docs/images/collage-ru.png)

Скриншоты в полном размере: [Активные](https://github.com/OlegTestov/obsidian-ai-session-atlas/raw/main/docs/images/active-grid-ru.png) · [Поиск](https://github.com/OlegTestov/obsidian-ai-session-atlas/raw/main/docs/images/search-ru.png) ·
[Статистика](https://github.com/OlegTestov/obsidian-ai-session-atlas/raw/main/docs/images/stats-ru.png) · [Вкладки агентов](https://github.com/OlegTestov/obsidian-ai-session-atlas/raw/main/docs/images/tabs-ru.png)

| | |
|---|---|
| **1 · Активные** | Живые карточки работающих сессий ([по агентам](#поддержка-агентов)). Во вкладке Atlas прямо из карточки: ответить, разрешить или отклонить запрос, ответить на вопрос, утвердить план Claude Code или остановить агента. Воркспейсы от 1 × 1 до 5 × 5. |
| **2 · Поиск** | Ищет по твоим запросам всех агентов, а по желанию — и по ответам, командам и изменённым файлам. Карточка показывает, где ты остановился, и изменённые файлы. **Продолжить** открывает сессию во вкладке, а **Открыть с помощью…** передаёт сессию Claude Code в Codex и обратно. |
| **3–4 · Статистика** | Токены, активное время, попадания в кеш и примерная стоимость (по ценам API для Claude Code и Codex, своя оценка OpenCode; не твой счёт) — по агенту, модели, теме и не только; твой недельный ритм. В шапке — лимиты Codex и, через строку состояния Atlas, Claude Code, если своей строки у тебя нет. |
| **5 · Вкладки агентов** | Агенты во вкладках терминала Obsidian, которые возвращаются после перезапуска. Цветные группы; агенты пишут друг другу через **почту между агентами**. |

## Начать

**Нужно:** macOS 12+, настольное приложение Obsidian 1.8.7+, хотя бы один агент (Claude Code, Codex
или OpenCode 2) и `python3` 3.8+ с SQLite FTS5 trigram (обычно он есть в Xcode Command Line Tools).

1. Установи и включи **AI Session Atlas**, как показано вверху (включи сторонние плагины, если попросит).
2. Нажми значок библиотеки на боковой панели (или команду **Открыть каталог сессий**). Большая история
   индексируется несколько минут; «Поиск» пишет «добавляю новые сессии в индекс…» и пока дополняет список.
   - Просит Command Line Tools? Нажми **Установить Command Line Tools** в **Настройки → AI Session Atlas →
     Состояние**, дождись конца установки macOS и нажми **Повторить** в каталоге.
3. В **Поиске** открой любую сессию: её карточка начинается с **Где остановились**. Или набери слово из
   своего запроса. Сессий ещё нет? Отправь запрос в любом агенте, дождись ответа и нажми **обновить
   индекс** в Поиске.

Ручная установка: положи `main.js`, `manifest.json` и `styles.css` из
[последнего выпуска](https://github.com/OlegTestov/obsidian-ai-session-atlas/releases/latest) в
`<хранилище>/.obsidian/plugins/session-atlas/`, перезапусти Obsidian и включи плагин.

**Не получается?** **Настройки → AI Session Atlas → Состояние** называет причину. Порт 8787 занят и другое — в разделе [Если что-то не так](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/docs/guide.ru.md#если-что-то-не-так).

| Что видишь | Что делать |
|---|---|
| Нет сессий Codex или OpenCode | OpenCode 1 не поддерживается: обнови до 2. Папка перенесена? В **Дополнительно: интеграции** укажи **Папка Codex** (потом команда **Перезагрузить плагин (вкладки и сессии остаются)**) или **Папка данных OpenCode** (потом **Пересканировать** в **Состоянии**). |
| Нет сессий Claude Code | Задан `CLAUDE_CONFIG_DIR`? Выполни `launchctl setenv CLAUDE_CONFIG_DIR <путь>` и перезапусти Obsidian. |
| Поиск ничего не показывает | Сбрось фильтры; отметь **показывать автоматические запуски** или **искать по всему, не только по запросам**. |
| Нет подходящего python3, а кнопки установки нет | Обнови Command Line Tools в «Обновлении ПО» или укажи **Свой python3** в **Дополнительно: диагностика**, потом **Перезапустить каталог** в **Состоянии**. |
| `claude`, `codex` или `opencode` не находится | Добавь его в `PATH` оболочки входа; **Состояние** показывает, что нашёл Atlas ([Если что-то не так](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/docs/guide.ru.md#если-что-то-не-так)). |

## Поддержка агентов

Поиск, статистика, вкладки и почта между агентами работают со всеми тремя агентами. Различия:

| | Claude Code | Codex | OpenCode 2 |
|---|---|---|---|
| Живые карточки | работающих сессий | интерактивных терминальных сессий (не приложения Codex) | сессий на его службе или во вкладках Atlas |
| **Открыть с помощью…** другого агента | ✅ | ✅ | — |
| Действия из карточек и почта между агентами | ✅ | ✅ | ✅ |
| Лимиты использования | в шапке, через строку состояния (если у тебя нет своей) | в шапке | лимиты провайдера в карточке |

OpenCode нужен ровно 2.3.2 для живых карточек с его службы, действий из карточек, почты, ИИ через его модель и отслеживания смены сессии во вкладке.

**Перенести** забирает работающую сессию из другого терминала во вкладку Atlas. Проверено с Claude Code 2.1.289, codex-cli 0.167 и 0.172, OpenCode 2.3.2 ·
[Подробнее о Codex](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/docs/guide.ru.md#поддержка-codex) ·
[Подробнее об OpenCode](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/docs/guide.ru.md#поддержка-opencode)

## Как это устроено

![На твоём Mac агенты сохраняют файлы сессий, Atlas их индексирует, Obsidian показывает; с Mac уходят четыре пунктирных пути: проверка лимитов Codex, пока открыт каталог, ИИ по твоему нажатию, режим раз в час, если включишь, и агенты во вкладках](https://github.com/OlegTestov/obsidian-ai-session-atlas/raw/main/docs/images/how-it-works-ru.svg)

## Приватность и раскрытия

Что Atlas делает за пределами хранилища, как требуют правила для разработчиков Obsidian. Что именно уходит,
все пути и процессы — в [полном списке раскрытий](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/docs/guide.ru.md#раскрытие-информации).

| | Что делает Atlas |
|---|---|
| **Сеть** | Сервер Atlas — локальный (`127.0.0.1:8787`), плюс локальная служба OpenCode. Нет телеметрии, рекламы, проверки обновлений и аккаунта Atlas. |
| **Автоматически** | Пока открыт каталог, `codex app-server` не чаще раза в 5 минут спрашивает у OpenAI расход (без данных сессий, выключается переключателем **Запрашивать лимиты Codex у OpenAI**). **Режим раз в час**, по умолчанию выключенный, отправляет до 8 сессий Claude Code и Codex в час через выбранного агента (Anthropic, OpenAI или твой поставщик Codex). |
| **ИИ по нажатию** | Включено по умолчанию. Отправляет карточки фактов или выдержку из сессии только после подтверждения предпросмотра: в Anthropic через твой `claude`, в OpenAI (или твоему поставщику Codex) через `codex` или поставщику твоей модели OpenCode, по твоему тарифу. |
| **Агенты во вкладках** | Обращаются к своим провайдерам. Новое письмо будит ждущего агента (включено по умолчанию); инструменты почты работают без запросов разрешения. |
| **Файлы** | Читает сессии и настройки в `~/.claude`, `~/.codex`, `~/.agents/skills/` и папках OpenCode. Пишет индекс, состояние вкладок и письма в `~/Library/Application Support/session-atlas/`, `~/.local/state/obsidian-agent-terminals/`, `~/.agent-mail/`. Переименование, удаление, экспорт, **Открыть с помощью…** и хук Codex (`~/.codex/hooks.json`) меняют файлы только по твоей команде. |
| **Строка состояния** | Добавляется при первом запуске в `~/.claude/settings.json`, если у Claude Code её нет (существующий файл сохраняется в резервную копию); она работает в каждой сессии Claude Code. Перед удалением плагина выключи **Показывать лимиты Claude Code в верхней панели**. |
| **Процессы** | Python-сервер, `ps`/`lsof`, твоя оболочка входа, `claude`, `codex` и служба OpenCode, `open` macOS, `sw_vers` и `xcode-select` (проверка Python и установка Command Line Tools). **Перенести** останавливает процесс Claude Code или Codex в другом терминале, чтобы продолжить его здесь. |
| **Буфер обмена** | Читается, только когда ты вставляешь во вкладку или в ответ из карточки; «Копировать» записывает выделенное. |

## Ещё

- [Полное руководство](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/docs/guide.ru.md):
  все возможности и настройки, где хранятся данные, удаление, решение проблем, разработка.
- [История изменений](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/CHANGELOG.md) ·
  [Как помочь проекту](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/CONTRIBUTING.md) ·
  [Безопасность](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/SECURITY.md) ·
  [Правила поведения](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/CODE_OF_CONDUCT.md) ·
  [Сторонние компоненты](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/THIRD-PARTY-NOTICES.md)
- Лицензия: [MIT](https://github.com/OlegTestov/obsidian-ai-session-atlas/blob/main/LICENSE) © Oleg Testov
