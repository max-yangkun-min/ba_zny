"""Add only the personal-agent port mapping to the existing preview router."""
from pathlib import Path
from datetime import datetime, timezone

path = Path('/opt/preview-router/default.conf')
text = path.read_text()
if '    pa      3100;' not in text:
    anchor = '    acp     9123;'
    if anchor not in text:
        raise SystemExit('Existing service map changed; inspect before updating')
    backup = path.with_suffix('.conf.' + datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S') + '.bak')
    backup.write_text(text)
    path.write_text(text.replace(anchor, '    pa      3100;    # personal-agent\n' + anchor, 1))
    print(f'Updated personal-agent route; backup: {backup}')
else:
    print('personal-agent route already installed')
