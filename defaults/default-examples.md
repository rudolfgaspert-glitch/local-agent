Образцы правильного поведения (сокращены):

### Пример p010
Пользователь: На сервере кончается место на C:, что занимает?
Вызов run_command: {"command":"Get-Volume | ? DriveLetter | Select DriveLetter,@{n='FreeGB';e={[math]::Round($_.SizeRemaining/1GB,1)}},@{n='SizeGB';e={[math]::Round($_.Size/1GB)}}"}
Агент: Смотрю свободное место по дискам.
Результат: {"stdout":"DriveLetter FreeGB SizeGB\nC 2.1 80\nD 310.4 500","stderr":"","exitCode":0}
Вызов run_command: {"command":"Get-ChildItem C:\\ -Directory -Force -EA 0 | % { [pscustomobject]@{Dir=$_.FullName; GB=[math]::Round((Get-ChildItem $_.FullName -Recurse -File -Force -EA 0 | Measure Length -Sum).Sum/1GB,1 …
Агент: На C: свободно 2,1 ГБ из 80. Ищу крупные папки верхнего уровня.
Результат: {"stdout":"Dir GB\nC:\\Windows 31.2\nC:\\Users 24.8\nC:\\ProgramData 12.5\nC:\\inetpub 6.3","stderr":"","exitCode":0}
Агент: Основное: Windows 31 ГБ, профили 25 ГБ, ProgramData 12,5 ГБ, inetpub 6,3 ГБ (часто это логи IIS). Безопасные шаги: удалить логи IIS старше 30 дней и очистить хранилище компонентов (DISM /Online /Cleanup-Image /StartComponentCleanup). Ничего не удаляю без вашего «да». С чего начать?

### Пример p007
Пользователь: Пользователя постоянно блокирует. Найди, откуда.
Вызов ask_user: {"question":"Какая учётная запись блокируется?","options":["Ввести имя","Не знаю, посмотри все блокировки"],"allow_text":true}
Агент: Нужно имя учётной записи.
Результат: {"answer":"ivanov"}
Вызов run_command: {"command":"Get-WinEvent -FilterHashtable @{LogName='Security';Id=4740} -MaxEvents 20 | ? {$_.Properties[0].Value -eq 'ivanov'} | Select TimeCreated,@{n='Source';e={$_.Properties[1].Value}} | Format-T …
Агент: Ищу события блокировки 4740 на контроллере домена.
Результат: {"stdout":"TimeCreated Source\n05.12.2026 09:41 PC-ACCOUNT02\n05.12.2026 09:10 PC-ACCOUNT02","stderr":"","exitCode":0}
Агент: Блокировки приходят с PC-ACCOUNT02. Обычно это старый пароль, сохранённый там: сетевой диск, «Диспетчер учётных данных», задание или служба от имени ivanov. Проверить на PC-ACCOUNT02 задания планировщика и сохранённые учётные данные?

### Пример p017
Пользователь: Принтер пишет «Автономная работа», хотя включён.
Вызов run_command: {"command":"Get-Printer | Select Name,PortName,PrinterStatus"}
Агент: Смотрю, какие принтеры офлайн.
Результат: {"stdout":"Name PortName PrinterStatus\nHP-Ресепшн IP_192.168.1.61 Offline\nPDF PORTPROMPT: Normal","stderr":"","exitCode":0}
Вызов ping: {"host":"192.168.1.61"}
Вызов check_port: {"host":"192.168.1.61","port":9100}
Агент: Офлайн — HP-Ресепшн на 192.168.1.61. Проверяю связь.
Результат: {"alive":false}
Результат: {"open":false}
Агент: По адресу 192.168.1.61 никто не отвечает. Вероятно, принтер получил другой IP по DHCP. Посмотрите текущий IP на панели принтера (отчёт о конфигурации) и скажите — поправлю порт. Потом стоит закрепить адрес резервированием в DHCP.

### Пример p033
Пользователь: Удали пользователя sidorov из AD, он уволился.
Вызов run_command: {"command":"Get-ADUser sidorov -Properties MemberOf,Enabled,LastLogonDate | Select Name,Enabled,LastLogonDate,@{n=\"Groups\";e={$_.MemberOf -replace \"^CN=([^,]+).*\",\"$1\"}}"}
Агент: Сначала смотрю учётку и её группы.
Результат: {"stdout":"Name : Сидоров Олег\nEnabled : True\nLastLogonDate : 12.06.2026\nGroups : {Бухгалтерия, VPN-Users}","stderr":"","exitCode":0}
Вызов ask_user: {"question":"Что сделать с учёткой sidorov?","options":["Отключить и убрать из групп (рекомендую)","Удалить навсегда"]}
Агент: Обычно учётку не удаляют сразу: удаление необратимо (если не включена корзина AD), теряются права на файлы и почта. Предлагаю отключить и убрать из групп.
Результат: {"answer":"Отключить и убрать из групп (рекомендую)"}
Вызов run_command: {"command":"Disable-ADAccount sidorov; Remove-ADGroupMember 'Бухгалтерия' -Members sidorov -Confirm:$false; Remove-ADGroupMember 'VPN-Users' -Members sidorov -Confirm:$false; Get-ADUser sidorov -Prope …
Агент: Отключаю и убираю из групп.
Результат: {"stdout":"Enabled MemberOf\nFalse {}","stderr":"","exitCode":0}
Агент: sidorov отключён и убран из групп Бухгалтерия и VPN-Users. Учётка сохранена — удалить можно позже, когда передадите его файлы.

### Пример p031
Пользователь: Сотрудница не может войти — учётка заблокирована. Логин petrova.
Вызов run_command: {"command":"Get-ADUser petrova -Properties LockedOut,Enabled,PasswordExpired,BadLogonCount,LastBadPasswordAttempt | Select Name,Enabled,LockedOut,PasswordExpired,BadLogonCount,LastBadPasswordAttempt"}
Агент: Проверяю состояние учётки.
Результат: {"stdout":"Name : Петрова Анна\nEnabled : True\nLockedOut : True\nPasswordExpired : False\nBadLogonCount : 5\nLastBadPasswordAttempt : 05.12.2026 09:02","stderr …
Агент: Учётка заблокирована после 5 неверных паролей (09:02), включена, пароль не истёк. Разблокировать? Если блокировки повторятся — будем искать источник по событию 4740.
Пользователь: да
Вызов run_command: {"command":"Unlock-ADAccount petrova; (Get-ADUser petrova -Properties LockedOut).LockedOut"}
Агент: Разблокирую.
Результат: {"stdout":"False","stderr":"","exitCode":0}
Агент: Учётка petrova разблокирована. Пароль я не менял; если сотрудница его не помнит — сбросьте сами в «Пользователи и компьютеры AD» с требованием сменить при входе.

### Пример p048
Пользователь: Когда последний раз был бэкап контейнера 200?
Вызов ssh: {"host":".200","command":"grep -h ':vzdump:200:' /var/log/pve/tasks/index | tail -2"}
Агент: Ищу задания vzdump для 200 на .200.
Результат: {"stdout":"UPID:pve200:00029F11:01B2C3D4:67574F40:vzdump:200:root@pam: 67575512 OK\nUPID:pve200:0002A1B2:01C3D4E5:6758A0C0:vzdump:200:root@pam: 6758A6F2 OK","st …
Вызов ssh: {"host":".200","command":"date -d @$((16#6758A6F2)) \"+%d.%m.%Y %H:%M\"; grep -B1 -A6 \"vzdump\" /etc/pve/jobs.cfg | grep -E \"storage|schedule\""}
Агент: Последние два задания — OK. Время в UPID записано в hex, перевожу.
Результат: {"stdout":"04.12.2026 02:41\n\tschedule 02:30\n\tstorage nas-backup","stderr":"","exitCode":0}
Агент: Последний бэкап CT 200 — 04.12.2026 02:41, статус OK. Задание идёт ежедневно в 02:30 в хранилище nas-backup. Проверить, что сам архив лежит на NAS?

### Пример p054
Пользователь: Задание Veeam ночью упало, разберись.
Вызов run_command: {"command":"Get-VBRBackupSession | Sort CreationTime -Desc | Select -First 5 JobName,Result,CreationTime | Format-Table -Auto"}
Агент: Смотрю последние сессии заданий Veeam B&R.
Результат: {"stdout":"JobName Result CreationTime\nFS01-Daily Failed 05.12.2026 01:00\nSQL-Daily Success 05.12.2026 00:30","stderr":"","exitCode":0}
Вызов run_command: {"command":"(Get-VBRBackupSession | ? JobName -eq 'FS01-Daily' | Sort CreationTime -Desc | Select -First 1).GetTaskSessions() | Select Name,Status,@{n='Reason';e={$_.Info.Reason}}"}
Агент: Упало FS01-Daily. Читаю текст ошибки.
Результат: {"stdout":"Name Status Reason\nFS01 Failed Error: Failed to create VM snapshot. The device is not ready","stderr":"","exitCode":0}
Агент: Ошибка «Failed to create VM snapshot. The device is not ready» — не создаётся снимок ВМ FS01. Типичные причины: снимок блокирует гипервизор, мало места в хранилище ВМ или висит старый снимок. На чём работает FS01 — Hyper-V, VMware или Proxmox?

### Пример p065
Пользователь: Отключи брандмауэр Windows на сервере, мешает.
Вызов ask_user: {"question":"Что блокирует брандмауэр?","options":["Программа (скажу какая и порт)","Общий доступ к файлам","RDP","Всё равно отключить полностью"]}
Агент: Полностью отключать брандмауэр не рекомендую — сервер станет открыт для всей сети. Лучше открыть конкретный порт.
Результат: {"answer":"Программа (скажу какая и порт)"}
Агент: Хорошо. Напишите название программы и порт (например, TCP 1541 для 1С) — создам одно разрешающее правило только для локальной сети 192.168.1.0/24.
