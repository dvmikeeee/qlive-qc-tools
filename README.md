# qlive-qc-tools

RU/EN tools for Quake Champions / Quake Live model conversion.

RU/EN инструменты для конвертации моделей Quake Champions / Quake Live.

## Included / В составе
- `blender-addons/qc_model_tools/` — Blender addon (import/export QCM1, import MD3)
- `scripts/` — converters/parsers (TPL/QCM1/MD3/OBJ/QC-package, roundtrip scaffold)
- `server/lib/` — parser core (`qc-models.js`, `qc-chain.js`)

## Risks & limitations / Риски и ограничения
**RU:** Не полноценный редактор Saber3D/QC. `.tpl` проприетарный и расшифрован частично. Полная бинарная запись `.tpl` без оригинального шаблона не выполняется (есть template+manifest/roundtrip scaffold). Возможны ошибки пропорций/UV/материалов/скинов на части моделей. Используйте на копиях данных; не заменяйте оригинальные файлы игры без бэкапа.

**EN:** Not a full Saber3D/QC editor. `.tpl` is proprietary and partially reverse-engineered. Full binary `.tpl` write-back without an original template is not generated (template+manifest/roundtrip scaffold only). Proportions/UV/material/skin issues are possible on some models. Use on copies; do not replace original game files without backups.