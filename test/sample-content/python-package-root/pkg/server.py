# An app inside a package, with its dependencies declared one folder up.
# Deploy pkg/server.py with the project root set to python-package-root, so
# that `pkg` is importable and requirements.txt is included.
from starlette.applications import Starlette

from pkg.routes import routes

app = Starlette(routes=routes)
