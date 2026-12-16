# Local Agent

Локальный агент-помощник для Windows с окном чата. Работает с любой языковой моделью через OpenAI-совместимый API (`/v1/chat/completions`: llama.cpp server, Ollama, LM Studio и т. п.). Читает и пишет файлы, запускает команды PowerShell, ищет по коду, по желанию работает с серверами по SSH. Внутри ничего ставить не нужно: это один exe (Node.js внутри).

Руководство пользователя: [GUIDE.md](GUIDE.md)

## Установка

1. Скачайте `LocalAgent-Setup.exe` из раздела **Releases** этого репозитория и запустите (права администратора не нужны). Программа ставится в `%LOCALAPPDATA%\Programs\LocalAgent`.
2. Файл не подписан, поэтому Windows SmartScreen может показать предупреждение: «Подробнее» -> «Выполнить в любом случае».
3. При первом запуске откроются Настройки: введите адрес вашего LLM-сервера (например `http://адрес-сервера:порт`), нажмите «Проверить», выберите модель. Ключ API необязателен (нужен только если сервер его требует); он хранится зашифрованным для вашей учётной записи Windows.

## Возможности

- Окно чата, потоковый ответ, карточки инструментов, список сохранённых чатов.
- Режимы прав: «Спрашивать всё», «Безопасное — само» (по умолчанию), «Полный доступ».
- Инструменты: чтение/запись/правка файлов, PowerShell, поиск, фоновые задачи, план задачи, вопросы пользователю, заметки между чатами, SSH (по желанию).
- Интерфейс на нескольких языках (ru, en, de, zh).
- Только локальный сервер `127.0.0.1:8777`, без внешних зависимостей в рантайме.

## Данные

| Что | Где |
|-----|-----|
| Настройки | `%LOCALAPPDATA%\local-agent\settings.json` |
| Ключ API | `%LOCALAPPDATA%\local-agent\api.key` (DPAPI) |
| Чаты, память, логи | `%LOCALAPPDATA%\local-agent\` |

Переменные окружения (необязательно): `LOCAL_AGENT_URL`, `LOCAL_AGENT_MODEL`, `LOCAL_AGENT_API_KEY`.

## Сборка из исходников

Нужны Node.js 26+ и Windows.

```powershell
npm ci
npm run build          # dist\<профиль>\local-agent.exe и LocalAgent-Setup.exe
```

Профиль — json в `profiles/`. `profiles/github.json` — общая сборка (адрес модели пустой, SSH-хостов нет). Свой профиль: скопируйте `profiles/example.local.json.txt` в `profiles/<имя>.local.json` (не попадает в репозиторий) и соберите `node build.mjs --profile <имя>`. Dev-запуск: `node src/gui.js`.

Необязательный центр памяти (внешний сервис долгосрочной памяти) выключен, пока не задан его адрес в файле `~/.local-agent/memcenter.json` (поле `base`) или в профиле (`memBase`, `memConfig`).

## Телефон и планшет (с версии 1.2.0)

Телефон, планшет или Mac с браузером работает только как просмотр и пульт: всё выполняется на ПК.

- Связь идёт через ваш собственный relay (папка `relay/`, Docker или `node relay/server.mjs`, см. `relay/README.md`). Relay нужно поставить за HTTPS (WebCrypto работает только по HTTPS), например `https://relay.example.com`.
- Настройка:
  1. Запустите relay с переменной `AGENT_TOKEN`.
  2. В программе: Настройки → Телефон: адрес relay, ключ relay, включите опцию.
  3. Нажмите «Подключить телефон» и отсканируйте QR-код камерой телефона.
  4. В меню Chrome выберите «Установить приложение» (Install app), в Safari — «На экран «Домой»» (Add to Home Screen).
- Шифрование сквозное: AES-256-GCM. Ключ находится только во фрагменте QR-ссылки; relay видит лишь метаданные.
- Секреты хранятся на ПК (DPAPI). В задачах используются по имени `{{secret:name}}`; на телефон и в модель в ходе телефонных задач не передаются, показываются как `***`.
- Задачи с телефона выполняются в ограниченном режиме «phone»: чтение и запись только в рабочей папке для телефона, короткий список команд только для чтения; всё остальное требует подтверждения на ПК. Опасные команды с телефона подтвердить нельзя.
- Задачи попадают только в чат «📱 Телефон» или в новый чат. Если агент занят, запросы ставятся в очередь.
- Нативного APK нет: приложение собирает сам Chrome при установке.

## Внимание бригадира (с версии 1.2.1)

Переключатель в шапке чата, для каждого чата отдельно: Обычно / Усиленное / Непрерывное.

- Работает только для подключений, отмеченных флажком «Местная модель (без расходов)» в Настройки → Подключения.
- Когда работа завершена, бригадир сам запускает круги проверки: результаты исполнителей, тесты, логи, код, безопасность, дизайн, документация.
- Мелкие правки (ошибки в коде, отступы, опечатки; до 30 строк, только существующие файлы, не тесты, не конфиги, не ключи, не .ssh и не AppData) он вносит сам: копия в `.la-review-backup`, проверка через `node --check` и `node --test`.
- Всё крупнее и все остальные действия уходят в «На утро» на решение владельца.
- Непрерывный режим останавливается после 2 пустых кругов, 120 минут или 20 кругов (настраивается в Настройки → Агент).
- Сообщение владельца, «Стоп» или задача с телефона прерывают работу.
- Плановые проверки исполнителей больше не показываются в чате; готовые отчёты исполнителей выводятся одной свёрнутой строкой.

## Окно: чаты и работа (с версии 1.2.2)

- Слева в окне только чаты; у каждого счётчики: ⚙ работают / ⚠ ждут вас / ✓ готово сегодня.
- Справа панель «Работа» с вкладками Исполнители / Задачи / На утро для текущего чата. Панель сворачивается; в узком окне открывается поверх чата.
- Завершённые исполнители в 00:00 переходят в «Архив». Завершённые задачи скрываются через 1 час.
- Фоновые задачи принадлежат чату, который их запустил, и имеют короткое название.
- 🔔 в шапке показывает всё, что ждёт владельца, по всем чатам.
- Точки состояния: синяя пульсирующая — работает; оранжевая — ждёт вас; серая ✓ — готово; красная — ошибка.

## 1.2.3

- Более безопасные проверки команд в режиме «safe»: изменяющие команды больше не проходят как «безопасные».

## 1.3.0

- Режим «Дежурство»: фоновые проверки локальной моделью, оповещения через ntfy.
- Режим «Два коллеги» (логик + инженер, любые подключения): оба изучают задачу параллельно, обсуждают план, инженер выполняет, логик проверяет; до 2 кругов доработки. В дежурстве доступен вызов ask_colleague (подсказка коллеги).
- Новые языки: французский, хинди, японский.
- «Выход» в трее теперь закрывает и окно.

## English

Local Agent is a Windows desktop chat agent for any OpenAI-compatible LLM server (llama.cpp, Ollama, LM Studio, ...). It reads and edits files, runs PowerShell commands, searches code and can optionally use SSH.

- Download `LocalAgent-Setup.exe` from **Releases** and run it (no admin rights). The exe is unsigned, so SmartScreen may warn: "More info" -> "Run anyway".
- On first run the Settings dialog asks for your LLM server address (for example `http://your-server:port`); the API key is optional and stored DPAPI-encrypted.
- Build from source: `npm ci && npm run build` (Node.js 26+, Windows). Custom defaults: copy `profiles/example.local.json.txt` to `profiles/<name>.local.json`.

## Phone and tablet (since 1.2.0)

A phone, tablet or Mac browser is only a viewer and remote control; everything runs on the PC.

- Connection goes through your own relay (folder `relay/`, Docker or `node relay/server.mjs`, see `relay/README.md`) behind HTTPS (WebCrypto requires HTTPS), e.g. `https://relay.example.com`.
- Setup: start the relay with `AGENT_TOKEN` → Settings → Phone: relay address, relay key, enable → «Connect phone» → scan the QR code with the phone camera → Chrome menu «Install app» / Safari «Add to Home Screen».
- End-to-end encryption: AES-256-GCM. The key exists only in the QR code fragment; the relay sees metadata only.
- Secrets are stored on the PC (DPAPI) and used by name `{{secret:name}}`; they are never sent to the phone or to the model during phone turns (shown as `***`).
- Phone turns run in a restricted «phone» mode: reads and writes only in the phone-work folder, a short list of read-only commands; everything else needs approval on the PC. Dangerous commands cannot be approved from the phone.
- Tasks go only to the «📱 Phone» chat or a new chat; requests are queued when the agent is busy.
- No native APK: Chrome builds the app itself on «Install».

## Foreman attention (since 1.2.1)

A switch in the chat header, set per chat: Normal / Enhanced / Continuous.

- Works only for connections marked «Local model (no cost)» in Settings → Connections.
- After the work is done, the foreman runs review rounds by itself: workers' results, tests, logs, code, security, design, docs.
- Small fixes (code bugs, indentation, typos; up to 30 lines, existing files only, not tests, configs, keys, `.ssh` or AppData) it makes itself, with a backup in `.la-review-backup`, and checks them with `node --check` / `node --test`.
- Everything bigger and every other action goes to «Morning» for the owner's decision.
- Continuous mode stops after 2 empty rounds, 120 min or 20 rounds (configurable in Settings → Agent).
- An owner message, Stop or a phone task interrupts it.
- Scheduled worker checks are no longer shown in the chat; finished worker reports are one collapsed line.

## Window: chats and work (since 1.2.2)

- The left column shows only chats, each with counters: ⚙ working / ⚠ waiting for you / ✓ done today.
- The right panel «Work» has tabs Workers / Jobs / Morning for the current chat. It is collapsible; in a narrow window it opens as an overlay.
- Finished workers move to «Archive» at 00:00. Finished jobs hide after 1 hour.
- Background jobs belong to the chat that started them and have a short title.
- 🔔 in the header lists everything waiting for the owner across chats.
- State dots: blue pulsing — working, orange — waiting, grey ✓ — done, red — error.

## 1.2.3

- Safer command checks in «safe» mode: state-changing commands no longer pass as «safe».

## 1.3.0

- Duty mode («Дежурство»): background checks by a local model, ntfy alerts.
- Two colleagues mode (logic + engineer, any connections): both study the task in parallel, discuss a plan, the engineer executes, the logic colleague reviews; up to 2 rework rounds. In duty mode, `ask_colleague` gives a hint from the other colleague.
- New languages: French, Hindi, Japanese.
- Tray Quit now also closes the window.

## Лицензия / License

MIT, см. [LICENSE](LICENSE).
