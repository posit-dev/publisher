# An R Shiny app in a subfolder, with renv.lock in the folder above. R Shiny
# apps must sit at the root of the bundle, so Publisher deploys this folder
# and scans it for dependencies instead of using the parent renv.lock.
library(shiny)

ui <- fluidPage(
  titlePanel("Shiny in a subfolder"),
  textOutput("greeting")
)

server <- function(input, output, session) {
  output$greeting <- renderText("Hello from app/app.R")
}

shinyApp(ui, server)
