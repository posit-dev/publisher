# A flat folder: app.py imports helpers.py from next to it, so it deploys
# from this folder, with this folder's requirements.txt. The folder above has
# a requirements.txt of its own, but deploying from there would take this
# folder off sys.path and break `import helpers`, so Publisher stays here
# without asking.
from flask import Flask

import helpers

app = Flask(__name__)


@app.route("/")
def index():
    return helpers.greeting()
