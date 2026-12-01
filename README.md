# Openproject-Nextcloud Integration Helm Chart

- [Dependencies](#dependencies)
- [Deploy Setup Locally (k3d)](#deploy-setup-locally-k3d)
- [Configuring the Deployment](#configuring-the-deployment)
- [PullPreview](pullpreview/docs/README.md)
- [Serve From Git Branch](#serve-from-git-branch)
- [Serve OpenProject From Local Branch](#serve-openproject-from-local-branch)
- [Serve Standalone OpenProject (Local Branch)](#serve-standalone-openproject-local-branch)
- [Trust Self-Signed Certificates](#trust-self-signed-certificates)
- [Running RSpec Tests](#running-rspec-tests)
- [End-to-end tests (Playwright)](#end-to-end-tests-playwright)
- [Available Make Commands](#available-make-commands)

## Dependencies

- [k3d](https://k3d.io/stable/#install-script)
- [docker](https://docs.docker.com/engine/install/)
- [helm](https://helm.sh/docs/intro/install/#through-package-managers)
- [helm-diff](https://github.com/databus23/helm-diff?tab=readme-ov-file#using-helm-plugin-manager--23x) plugin
- [helmfile](https://helmfile.readthedocs.io/en/latest/#installation)
- [kubectl](https://kubernetes.io/docs/tasks/tools/#kubectl)
- [kustomize](https://kubectl.docs.kubernetes.io/installation/kustomize/binaries)
- [make](https://sp21.datastructur.es/materials/guides/make-install.html)

## Deploy Setup Locally (k3d)

1. Setup Kubernetes cluster and necessary resources:

   ```bash
   make setup
   ```

2. Deploy the integration chart:

   ```bash
   make deploy
   ```

3. Check the pods:

   ```bash
   kubectl get pods -n opnc-integration
   ```

4. Add these hosts to your `/etc/hosts` file:
   ```bash
   echo "127.0.0.1	openproject.test nextcloud.test keycloak.test openproject-assets.test xwiki.test gitlab.test squashtm.test" | sudo tee -a /etc/hosts
   ```

NOTE: make sure at least one `setup-job-*` pod is completed successfully before proceeding. `helmfile sync` deletes and recreates the `setup-job` Job on each deploy (immutable Job spec), so setup re-runs after values/script changes.

```bash
NAME                                          READY   STATUS      RESTARTS   AGE
setup-job-5nwlm                               0/1     Error       0          17m
setup-job-mkgrf                               0/1     Completed   0          12m
```

Access the services via the following URLs (local defaults `admin` / `admin`; Keycloak users alice/brian use `1234`):

- OpenProject: [https://openproject.test](https://openproject.test)
- Nextcloud: [https://nextcloud.test](https://nextcloud.test)
- Keycloak: [https://keycloak.test](https://keycloak.test)
- XWiki: [https://xwiki.test](https://xwiki.test)
- GitLab: [https://gitlab.test](https://gitlab.test) (enable with `gitlab.enabled: true` in `environments/override.yaml`)
- Squash TM: [https://squashtm.test/squash](https://squashtm.test/squash) (enable with `squashtm.enabled: true` in `environments/override.yaml`)

> [!NOTE]
> XWiki will take good amount of time to install the standard flavor (PostgreSQL image tag `*-postgres-tomcat`).
>
> You can check the installation logs: `kubectl logs -n opnc-integration -f xwiki-0`
>
> GitLab and Squash TM are optional and off by default. Squash image tag defaults to `charts/squashtm/values.yaml`; pin with `squashtm.version` (see [Docker Hub tags](https://hub.docker.com/r/squashtest/squash/tags)). Local Squash login defaults to `admin` / `admin`; set `squashtm.adminPassword` in `environments/override.yaml` to replace it at deploy (PullPreview always sets this from the `SQUASHTM_ADMIN_PASSWORD` GitHub secret). The Squash image is amd64-only, so on Apple Silicon it runs under emulation and the first start is slow. Chart Postgres is stock `postgres` now; if an older local deploy left a Bitnami Squash PVC, destroy and delete it before redeploy (`helmfile destroy -l name=squashtm`, then `kubectl -n opnc-integration delete pvc data-squashtm-postgresql-0`).
>
> **PullPreview** never uses these local defaults. It requires GitHub secrets `PULLPREVIEW_ADMIN_PASSWORD`, `PULLPREVIEW_USER_PASSWORD`, and `PULLPREVIEW_MCP_TOKEN` (see [pullpreview/docs/README.md](pullpreview/docs/README.md#secrets-required-for-every-preview-deploy)).

To uninstall the deployment, run:

```bash
make teardown
```

or if you want to delete the K8s cluster as well, run:

```bash
make teardown-all
```

## Configuring the Deployment

⚠️ Do not edit `charts/opnc-integration/values.yaml` directly.
All configuration changes must go into `environments/override.yaml`, which will override the default values for all environments. Also, the changes in this file will not be seen by git, so it is convenient and safe to use it for changing any configuration.

Usage:

Copy the [override.yaml.example](./environments/override.yaml.example) to `environments/override.yaml` and add the configs as needed.

```yaml
# Example: environments/override.yaml
integration:
  setupMethod: 'sso-external'

nextcloud:
  extraApps:
    - name: integration_openproject
      version: '2.8.1'

openproject:
  version: '18.0-rc-slim'
```

Once the `override.yaml` file is updated, redeploy the charts using the desired command:

```bash
make deploy
# or
make deploy-dev
# or
make deploy-op-standalone
```

## PullPreview

PullPreview deploys the integration stack on Hetzner for PR previews and manual E2E runs. See **[`pullpreview/docs/README.md`](pullpreview/docs/README.md)** for smoke vs full stack deploy, DAG helmfile order, CI workflows, secrets, and validation.

## Serve From Git Branch

You can serve the OpenProject and Nextcloud servers using a specific git branch. Set the following config in the [config.yaml](./environments/default/config.yaml) file:

```yaml
openproject:
  gitSourceBranch: '<git-branch-name>'

nextcloud:
  gitSourceBranch: '<git-branch-name>'
```

Helmfile installs [`charts/opnc-nextcloud-pvc`](charts/opnc-nextcloud-pvc) in a `nextcloud-pvc` release immediately before Nextcloud when `gitSourceBranch` is set (`wait: false` — the PVC uses `WaitForFirstConsumer` and binds when the Nextcloud pod is scheduled).

Similarly, you can enable Nextcloud apps using a specific git branch:

```yaml
nextcloud:
  enableApps:
    - name: 'app_name'
      gitBranch: '<app-git-branch>'
```

_**NOTE**: This can take a long time to build the source code and deploy the application._

## Serve OpenProject From Local Branch

You can serve the OpenProject using the local source path. Run the following command:

1. Teardown existing deployment (if any):

   ```bash
   make teardown-all
   ```

2. Setup the cluster again with local source path:

   ```bash
   OP_LOCAL_REPO_DIR=<path-to-local-openproject-repo> make setup
   ```

3. Deploy the dev setup:

   ```bash
   make deploy-dev
   ```

_**NOTE**: This can take a long time to build the source code and deploy the application._

## Serve Standalone OpenProject (Local Branch)

You can serve the OpenProject in standalone mode for the development setup. This doesn't run Nextcloud and Keycloak. Run the following command:

1. Teardown existing deployment (if any):

   ```bash
   make teardown-all
   ```

2. Setup the cluster again with local source path:

   ```bash
   OP_LOCAL_REPO_DIR=<path-to-local-openproject-repo> make setup
   ```

3. Deploy the dev setup:

   ```bash
   make deploy-op-standalone
   ```

## Trust Self-Signed Certificates

If you are using self-signed certificates, you may need to trust them in your browser. Follow these steps:

1. Get the certificate from the cluster:

   ```bash
   kubectl get secret opnc-ca-secret -n opnc-integration -o jsonpath='{.data.ca\.crt}' | base64 -d > opnc-root-ca.crt
   ```

2. Import the certificate:

   **a. Linux**

   ```bash
   sudo cp opnc-root-ca.crt /usr/local/share/ca-certificates/
   sudo update-ca-certificates
   ```

   Import the certificate into the certificates store (for browsers):

   ```bash
   certutil -A -n "NC-OP Integration Root CA" -t TC -d sql:"$HOME/.pki/nssdb" -i opnc-root-ca.crt
   ```

   **b. macOS**

   ```bash
   sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain opnc-root-ca.crt
   ```

## Running RSpec Tests

You can run the RSpec tests when running the setup in development mode.

1. Run the setup in development mode:

   ```bash
   make deploy-dev
   # or
   make deploy-op-standalone
   ```

   Or, make sure the following configs are set:

   ```yaml
   # environments/default/config.yaml
   railsEnv: 'development'
   enableTestSetup: true
   ```

2. Run the tests:

   ```bash
   make run-rspec-test SPEC=spec/features/auth/login_spec.rb
   ```

## Available Make Commands

Check all available make targets/commands.

```bash
make help
```

## End-to-end tests (Playwright)

E2E tests live under [`e2e/`](e2e/) (subtree-merged from `opf/openproject-e2e`). Deploy the stack locally first ([Deploy Setup Locally (k3d)](#deploy-setup-locally-k3d)), then follow **[`e2e/README.md`](e2e/README.md)** for running tests, env vars, and links to convention docs.
