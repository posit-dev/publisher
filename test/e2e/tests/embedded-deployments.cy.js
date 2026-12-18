// Copyright (C) 2025 by Posit Software, PBC.

// Purpose: Exercise embedded PCS deployments (FastAPI) from workspace root and subdirectory.
// - Validates TOML fields (title, type, entrypoint) and required files (order-agnostic).
// - Demonstrates writing additional TOML content (Python version) pre-deploy.
describe(
  "Embedded Deployments Section",
  { tags: "@uses-posit-connect-server" },
  () => {
    // Global setup - run once for entire test suite
    before(() => {
      cy.initializeConnect();
    });

    beforeEach(() => {
      cy.clearupDeployments();
      cy.visit("/");
      cy.getPublisherSidebarIcon().click();
      cy.waitForPublisherIframe();
      cy.debugIframes();
      cy.resetCredentials();
      cy.setAdminCredentials();
    });

    describe("Create PCS Deployments", () => {
      afterEach(() => {
        cy.clearupDeployments();
      });

      it("PCS fastapi at top of workspace", () => {
        // We use `requires-python` to support multiple versions,
        // which was added in 2025.03. We can test this before, but
        // we need to match the version of python exactly then with
        // what's in the image.
        cy.skipIfConnectVersionBefore("2025.03");

        // Ensure Publisher is in the expected initial state
        cy.expectInitialPublisherState();

        cy.createPCSDeployment(
          ".",
          "simple.py",
          "fastapi-base-directory",
          (tomlFiles) => {
            const { contents: config } = tomlFiles.config;
            const { name: cfgName } = tomlFiles.config;
            const { name: recName } = tomlFiles.contentRecord;

            expect(config.title).to.equal("fastapi-base-directory");
            expect(config.type).to.equal("python-fastapi");
            expect(config.entrypoint).to.equal("simple.py");

            // Assert required files without relying on order
            expect(config.files).to.include.members([
              "/simple.py",
              "/requirements.txt",
              `/.posit/publish/${cfgName}`,
              `/.posit/publish/deployments/${recName}`,
            ]);
            return tomlFiles;
          },
        ).deployCurrentlySelected();

        cy.findUniqueInPublisherWebview(
          '[data-automation="publisher-deployment-section"]',
        ).should("exist");
      });

      it("PCS fastAPI in subdirectory of workspace", () => {
        // We use `requires-python` to support multiple versions,
        // which was added in 2025.03. We can test this before, but
        // we need to match the version of python exactly then with
        // what's in the image.
        cy.skipIfConnectVersionBefore("2025.03");

        // Ensure Publisher is in the expected initial state
        cy.expectInitialPublisherState();

        cy.createPCSDeployment(
          "fastapi-simple",
          "fastapi-main.py",
          "fastapi-sub-directory",
          (tomlFiles) => {
            const { contents: config } = tomlFiles.config;
            const { name: cfgName } = tomlFiles.config;
            const { name: recName } = tomlFiles.contentRecord;

            expect(config.title).to.equal("fastapi-sub-directory");
            expect(config.type).to.equal("python-fastapi");
            expect(config.entrypoint).to.equal("fastapi-main.py");

            // Order-agnostic required files
            expect(config.files).to.include.members([
              "/fastapi-main.py",
              "/requirements.txt",
              `/.posit/publish/${cfgName}`,
              `/.posit/publish/deployments/${recName}`,
            ]);
            return tomlFiles;
          },
        ).deployCurrentlySelected();

        cy.findUniqueInPublisherWebview(
          '[data-automation="publisher-deployment-section"]',
        ).should("exist");
      });

      it("PCS fastapi package deployed from its parent folder", () => {
        // pkg/server.py imports `pkg.helpers` and names its app `api`, so
        // the only working root is the parent, with no prompt for either.
        cy.skipIfConnectVersionBefore("2025.03");
        cy.expectInitialPublisherState();

        cy.createPCSDeployment(
          "fastapi-package-root",
          "server.py",
          "fastapi-package-root",
          (tomlFiles) => {
            const { contents: config } = tomlFiles.config;
            expect(config.type).to.equal("python-fastapi");
            expect(config.entrypoint).to.equal("pkg.server:api");
            expect(config.files).to.include.members(["*", "/requirements.txt"]);
            return tomlFiles;
          },
          { entrypointDir: "fastapi-package-root/pkg" },
        ).deployCurrentlySelected();

        cy.findUniqueInPublisherWebview(
          '[data-automation="publisher-deployment-section"]',
        ).should("exist");
      });

      it("PCS fastapi in a subfolder, choosing the parent folder", () => {
        // app/ has no dependency file and the parent does, so Publisher
        // asks which folder to deploy from.
        cy.skipIfConnectVersionBefore("2025.03");
        cy.expectInitialPublisherState();

        cy.createPCSDeployment(
          "fastapi-root-choice",
          "main.py",
          "fastapi-root-choice",
          (tomlFiles) => {
            const { contents: config } = tomlFiles.config;
            expect(config.type).to.equal("python-fastapi");
            expect(config.entrypoint).to.equal("app.main:app");
            expect(config.files).to.include.members(["*", "/requirements.txt"]);
            return tomlFiles;
          },
          {
            entrypointDir: "fastapi-root-choice/app",
            projectRoot: "fastapi-root-choice",
          },
        ).deployCurrentlySelected();

        cy.findUniqueInPublisherWebview(
          '[data-automation="publisher-deployment-section"]',
        ).should("exist");
      });
    });
  },
);
