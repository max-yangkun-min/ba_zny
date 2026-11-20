# Optional appearance tokens

Hosts can set these tokens to change structural treatment without adding a
business component branch. Unset tokens preserve the existing component style.
The built-in Web defines them only in its selected Win98 stylesheet; SDK hosts
and the default/military appearances leave them unset.

| Token | Consumer | Default |
| --- | --- | --- |
| `--ui-control-border-width` | Button | 1px |
| `--ui-input-border-width` | Input | 1px |
| `--ui-input-border-color` | Input | `--color-input` |
| `--ui-input-shadow` | Input | none |
| `--ui-window-shadow` | DialogContent | `--swf-shadow-overlay` |
| `--ui-title-background` / `--ui-title-foreground` | DialogHeader | transparent / inherited |
| `--ui-tab-shadow` | TabsTrigger | none |
| `--ui-menu-shadow` | DropdownMenuContent | `--shadow-md` |

Existing `data-slot` attributes identify buttons, tabs, menus and window headers
for appearance-specific structural CSS. Their focus, keyboard and close behavior
remains with the existing Radix components.
