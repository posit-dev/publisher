# A flat folder: app.py imports helpers.py from next to it. Choosing the
# folder above as the project root would take this folder off sys.path and
# break `import helpers`, so Publisher warns about that root and preselects
# this folder.
from flask import Flask

import helpers

app = Flask(__name__)


@app.route("/")
def index():
    return helpers.greeting()
