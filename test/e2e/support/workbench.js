// Copyright (C) 2025 by Posit Software, PBC.

/**
 * Support file containing Workbench-specific Cypress commands
 */

// Login for the running container, set by restartWorkbench
let workbenchLogin;

/**
 * Logs into Workbench as the container's test user and waits for the UI to load
 * Requires restartWorkbench to have run first
 */
Cypress.Commands.add("visitAndLoginToWorkbench", () => {
  const { username, password } = workbenchLogin;
  cy.log(`Logging into Workbench as ${username}`);

  cy.visit("/");

  // Enter credentials and submit the form
  cy.get("#username").type(username);
  cy.get("#password").type(password);
  cy.get("#signinbutton").click();

  // Wait for the main workbench UI to load
  cy.get("button").contains("New Session").should("be.visible");

  cy.log("Successfully logged into Workbench");
});

/**
 * Replaces the Workbench container with a fresh one that has the Publisher extension installed
 * All of the setup is in test/scripts/start-workbench.sh, which prints the login to use
 */
Cypress.Commands.add("restartWorkbench", () => {
  cy.log("Starting fresh Workbench container");

  cy.shell("just start-workbench", {
    failOnNonZeroExit: false,
    timeout: 180_000, // The script allows 90s for startup, plus the extension install
  }).then(({ exitCode, stdout, stderr }) => {
    if (exitCode !== 0) {
      throw new Error(
        `Failed to start Workbench. Exit code: ${exitCode}\n${stderr}`,
      );
    }

    const outputs = Object.fromEntries(
      stdout.split("\n").map((line) => {
        const [key, ...value] = line.split("=");
        return [key, value.join("=")];
      }),
    );
    workbenchLogin = {
      username: outputs.WORKBENCH_USER,
      password: outputs.WORKBENCH_PASSWORD,
    };
    cy.log("Workbench is ready");
  });
});

/**
 * Starts a Positron session in Workbench and waits for it to be ready
 * This includes waiting for all necessary UI elements and session initialization
 */
Cypress.Commands.add("startPositronSession", () => {
  cy.log("Starting Positron session");

  // Start a Positron session
  // TODO remove this workaround for "All types of sessions are disabled" error after Workbench 2025.12.0 is released
  cy.get("button")
    .contains("New Session")
    .should("be.visible")
    .and("be.enabled");
  // eslint-disable-next-line cypress/no-unnecessary-waiting
  cy.wait(500);
  cy.get("button").contains("New Session").click();
  cy.get("button").contains("Positron").click();
  cy.get("button").contains("Launch").click();

  // Wait for the Workbench UI to load
  cy.waitForWorkbenchToLoad();

  // Wait for the session to start, a new session usually takes ~30s
  cy.contains(/Welcome.*Positron/i).should("be.visible");

  // Do not wait for additional extensions or interpreter at this point, we will do that after opening a project

  cy.log("Positron session started and ready");
});

/**
 * Waits for the Workbench UI to load by checking for the presence of the workbench indicator and network idle
 */
Cypress.Commands.add("waitForWorkbenchToLoad", () => {
  cy.log("Waiting for Workbench UI to load");
  // Workbench indicator in bottom status bar, uses a longer timeout to accommodate slow loads
  // TODO Takes about 10 seconds when using the container manually, but about 75 seconds when running with Cypress
  // locally and... even longer in CI, possibly due to resource constraints?
  cy.get("[id='rstudio.rstudio-workbench']", { timeout: 480_000 }).should(
    "be.visible",
  );

  // Instead of waiting for additional UI elements wait for specific network activity to finish
  // /vscode-remote-resource seems to be the last batch of API calls made before everything is ready
  cy.waitForNetworkIdle("GET", "/vscode-remote-resource", 2_000);

  cy.log("Workbench UI loaded");
});

/**
 * Checks if an interpreter is ready without attempting to start one
 * @returns {Cypress.Chainable<boolean>} - Returns a chainable boolean indicating if interpreter is ready
 */
Cypress.Commands.add("isInterpreterReady", () => {
  cy.log("Checking if interpreter is ready");

  return cy.document({ log: false }).then(($document) => {
    const loadedSelector = $document.querySelector(
      '[aria-label="Select Interpreter Session"]',
    );
    return loadedSelector !== null;
  });
});

/**
 * Waits for the interpreter to be ready, with a maximum timeout of 30 seconds
 * Uses isInterpreterReady internally and will fail the test if timeout is reached
 * @returns {Cypress.Chainable<boolean>} - Returns a chainable boolean that will be true when interpreter is ready
 */
Cypress.Commands.add("waitForInterpreterReady", () => {
  cy.log("Waiting for interpreter to be ready");

  return cy.waitUntil(() => cy.isInterpreterReady().then((ready) => ready), {
    timeout: 30_000,
    interval: 1_000,
    errorMsg: "Interpreter was not ready within 30 seconds",
  });
});

/**
 * Creates a new Positron deployment in Workbench
 *
 * Note: This function is derived from the VS Code deployment flow in the main Publisher extension tests,
 * but has been specifically adapted for the Workbench UI environment which has different navigation
 * patterns, element selectors, and timing considerations. In particular, the Workbench integration
 * requires additional steps to handle the Positron editor context and different menu structures.
 *
 * @param {string} projectDir - The directory containing the project to deploy
 * @param {string} entrypointFile - The primary file to use as the entrypoint (e.g., "index.html")
 * @param {string} title - The title to give to the deployment
 * @param {Function} verifyTomlCallback - Callback function to verify TOML configuration
 *        The callback receives an object with structure: {
 *          config: { name: string, path: string, contents: Object },
 *          contentRecord: { name: string, path: string, contents: Object }
 *        }
 * @param {string} [platformType="Connect"] - The type of platform to deploy to ("Connect" for Posit Connect or "Cloud" for Posit Connect Cloud)
 * @returns {Cypress.Chainable} - Chain that can be extended with additional deployment actions
 */
Cypress.Commands.add(
  "createPWBDeployment",
  (
    projectDir,
    entrypointFile,
    title,
    verifyTomlCallback,
    platformType = "Connect",
  ) => {
    cy.log("Creating Positron deployment in Workbench");

    // Temporarily ignore uncaught exception due to a vscode worker being cancelled at some point
    cy.on("uncaught:exception", () => false);

    // Open the entrypoint ahead of time for easier selection later
    // Uses the Workbench-specific open folder flow
    // Note this deviates from VS Code logic as it does not handle 'projectDir = "."' but that might not be needed here
    // Drive the command directly instead of clicking the Welcome-page button: the button's
    // label/state depends on the Welcome page's async "Environment setup" health checks
    cy.runCommandPaletteCommand("File: Open Folder...");
    cy.get(".quick-input-widget").within(() => {
      cy.get(".quick-input-box input").should("be.visible");
      cy.get('.monaco-list-row[aria-label=".positron-server"]').should(
        "be.visible",
      );
      // Open the project from within the content-workspace directory using the full path
      cy.get(".quick-input-box input").type("{selectall}" + "{del}");
      cy.get(".quick-input-box input").type(
        `/content-workspace/` + `${projectDir}`,
      );
      // Need to pace the test slightly to allow the selection to register or clicking "OK" sometimes does not work
      cy.get(`.monaco-list-row[aria-label="${projectDir}"]`)
        .should("be.visible")
        .click();
      // Need to pace the test slightly to allow the selection to register or clicking "OK" sometimes does not work
      cy.get(`.monaco-list-row[aria-label="${projectDir}"]`).should(
        "not.exist",
      );
      cy.get(".quick-input-header a[role='button']").contains("OK").click();
    });

    // open the entrypoint file
    cy.get(".explorer-viewlet")
      .find(`[aria-label="${entrypointFile}"]`)
      .should("be.visible")
      .dblclick();

    // confirm that the file got opened in a tab
    cy.get(".tabs-container")
      .find(`[aria-label="${entrypointFile}"]`)
      .should("be.visible");

    cy.waitForWorkbenchToLoad();
    // Workbench automatically selects an interpreter based on the project that has been opened, skip for "static"
    if (projectDir !== "static") {
      cy.waitForInterpreterReady();
    }

    // Activate the publisher extension
    // Note in Workbench the viewport size causes Publisher item to be hidden in the "..." menu
    // Match on aria-haspopup + aria-label rather than role: newer Positron builds
    // switched the overflow button's role from "button" to "tab".
    cy.get(
      '[id="workbench.parts.activitybar"] .action-item[aria-haspopup="true"][aria-label="Additional Views"]',
      {
        timeout: 30_000,
      },
    ).click();

    // Wait for popup menu that contains Publisher to appear
    cy.get('.monaco-menu .actions-container[role="menu"]')
      .should("be.visible")
      .within(() => {
        // Even a double-click the Posit Publisher menu item sometimes fails to open it for some reason
        // TODO try to determine some other way to make this more reliable than a hardcoded wait
        // eslint-disable-next-line cypress/no-unnecessary-waiting
        cy.wait(1_000);

        cy.findByLabelText("Posit Publisher").dblclick();
      });

    // Small wait to allow the UI to settle in CI before proceeding
    // TODO try to determine some other way to make this more reliable than a hardcoded wait
    // eslint-disable-next-line cypress/no-unnecessary-waiting
    cy.wait(1_000);

    cy.debugIframes();

    // Create a new deployment via the select-deployment button
    cy.publisherWebview()
      .findByTestId("select-deployment")
      .then((dplyPicker) => {
        Cypress.$(dplyPicker).trigger("click");
      });

    // Ux displayed via quick input
    // This has taken longer than 4 seconds on some laptops, so we're increasing the timeout
    cy.get(".quick-input-widget", { timeout: 10_000 }).should("be.visible");

    // Confirm we've got the correct sequence
    cy.get(".quick-input-titlebar").should("have.text", "Select Deployment");

    // Create a new deployment
    cy.get(".quick-input-list").contains("Create a New Deployment").click();

    // Prompt for select entrypoint
    // Note this deviates from the VS Code logic and does not currently handle projectDir = "."
    const targetLabel = `${entrypointFile}, Open Files`;
    cy.get(".quick-input-widget")
      .should("contain.text", "Select a file as your entrypoint")
      .find(`[aria-label="${targetLabel}"]`)
      .click();

    cy.get(".quick-input-widget")
      .should("contain.text", "Create a New Deployment")
      .find("input")
      .type(`${title}` + "{enter}");

    cy.get(".quick-input-widget")
      .should("be.visible")
      .within(() => {
        cy.get('[role="listbox"]')
          .should("have.attr", "aria-label")
          .and("include", "Please select the platform");

        // Choose the appropriate platform based on the platformType parameter
        if (platformType.toLowerCase().includes("cloud")) {
          cy.get(
            '[aria-label="Posit Connect Cloud, Deploy data applications and documents online. Free plan available."]',
          ).click();
        } else {
          cy.get(
            '[aria-label="Posit Connect, Deploy data applications, documents, APIs, and more to your server."]',
          ).click();
        }
      });

    cy.get(".quick-input-widget")
      .should("contain.text", "Please provide the Posit Connect server's URL")
      .find("input")
      .type("http://connect-publisher-e2e:3939" + "{enter}");

    // Wait for the authentication method selection dialog
    cy.get(".quick-input-widget")
      .should("be.visible")
      .within(() => {
        // Verify we're on the authentication method selection screen using the input's aria-label
        cy.get(
          'input[aria-label="Select authentication method - Create a New Deployment"]',
        ).should("be.visible");

        // Click on the "API Key" option
        cy.get('[aria-label="API Key, Manually enter an API key"]')
          .should("be.visible")
          .click();
      });

    cy.env(["BOOTSTRAP_ADMIN_API_KEY"]).then(({ BOOTSTRAP_ADMIN_API_KEY }) => {
      cy.get(".quick-input-widget")
        .should("contain.text", "The API key")
        .find("input")
        .type(BOOTSTRAP_ADMIN_API_KEY + "{enter}");
    });

    cy.get(".quick-input-widget")
      .should("contain.text", "Enter a unique nickname for this server")
      .find("input")
      .type("Posit Connect" + "{enter}");

    return cy
      .getPublisherTomlFilePaths(projectDir)
      .then((filePaths) => {
        cy.waitForContentRecordInConfig(filePaths);
        let result = {
          config: {
            name: filePaths.config.name,
            path: filePaths.config.path,
            contents: {},
          },
          contentRecord: {
            name: filePaths.contentRecord.name,
            path: filePaths.contentRecord.path,
            contents: {},
          },
        };
        cy.loadTomlFile(filePaths.config.path)
          .then((config) => {
            result.config.contents = config;
          })
          .loadTomlFile(filePaths.contentRecord.path)
          .then((contentRecord) => {
            result.contentRecord.contents = contentRecord;
          })
          .then(() => {
            return result;
          });
      })
      .then((tomlFiles) => {
        return verifyTomlCallback(tomlFiles);
      });
  },
);
