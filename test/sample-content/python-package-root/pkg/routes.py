from starlette.responses import PlainTextResponse
from starlette.routing import Route


async def homepage(request):
    return PlainTextResponse("Hello from a package in a subfolder.")


routes = [Route("/", homepage)]
