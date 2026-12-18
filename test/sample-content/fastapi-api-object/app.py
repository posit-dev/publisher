# The app object is named `api`, not `app`, so Connect can't find it on its
# own. Publisher detects it and writes the entrypoint as `app:api`.
from fastapi import FastAPI

api = FastAPI()


@api.get("/")
def root():
    return {"message": "Hello from an app object named api"}
