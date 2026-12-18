from fastapi import FastAPI

from pkg.helpers import shout

api = FastAPI()


@api.get("/shout")
def get_shout(text: str) -> str:
    return shout(text)
