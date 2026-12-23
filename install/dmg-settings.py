# dmgbuild settings for the release disk image (install/release.sh): the app beside a link to Applications, over a background
# with an arrow, so a person sees what to do. Laid out without Finder,
# so building it needs no Automation permission. Defines: app (the .app path), background (the background image).
import os.path
app = defines.get('app')  # noqa: F821 (dmgbuild passes `defines`)
files = [app]
symlinks = {'Applications': '/Applications'}
badge_icon = None
icon_locations = {os.path.basename(app): (170, 190), 'Applications': (490, 190)}
background = defines.get('background')  # noqa: F821
window_rect = ((200, 120), (660, 400))
default_view = 'icon-view'
show_icon_preview = False
show_status_bar = False
show_tab_view = False
show_toolbar = False
show_pathbar = False
show_sidebar = False
icon_size = 128
text_size = 13
format = 'UDZO'
