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

## English

Local Agent is a Windows desktop chat agent for any OpenAI-compatible LLM server (llama.cpp, Ollama, LM Studio, ...). It reads and edits files, runs PowerShell commands, searches code and can optionally use SSH.

- Download `LocalAgent-Setup.exe` from **Releases** and run it (no admin rights). The exe is unsigned, so SmartScreen may warn: "More info" -> "Run anyway".
- On first run the Settings dialog asks for your LLM server address (for example `http://your-server:port`); the API key is optional and stored DPAPI-encrypted.
- Build from source: `npm ci && npm run build` (Node.js 26+, Windows). Custom defaults: copy `profiles/example.local.json.txt` to `profiles/<name>.local.json`.

## Лицензия / License

MIT, см. [LICENSE](LICENSE).
