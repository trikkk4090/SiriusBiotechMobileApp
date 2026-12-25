# SiriusAI

Распакуйте архив целиком. В папке SiriusAI установите зависимости один раз.
Проверено с Python 3.13.

```
python -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
```

В Windows откройте start.cmd. Дождитесь приглашения > и вводите по одной фразе.
Для выхода введите /exit. При первом запуске 15 частей в папке model автоматически объединяются в best.safetensors с проверкой SHA-256. После установки можно работать без интернета.

В Linux используйте .venv/bin/python вместо .venv\Scripts\python.exe.

```
.venv\Scripts\python.exe -m sirius.predict
.venv\Scripts\python.exe -m sirius.predict "нейробиология"
.venv\Scripts\python.exe -m sirius.predict --tags-only
```

Модель выбирает теги, а справочник группирует их по направлениям. Возможны ошибки и пропуски.
