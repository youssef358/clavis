# Deploying Clavis on AWS

This is the runbook for running Clavis on one AWS Lightsail server in Stockholm (`eu-north-1`):
every step only the owner can do, in order, with each value and where it goes. No value is ever
written here, in git or in GitHub's logs.

What runs where:

- **The server** (Lightsail, 8 GB, Ubuntu LTS) runs `deploy/compose.yml` with `deploy/compose.aws.yml`
  laid over it: Caddy (HTTPS, the only public ports), the web-app, the API, the worker, the chat
  service, Postgres and Temporal's dev server. Everything lives in `/opt/clavis`.
- **Clavis's key** runs on Amazon Bedrock in `eu-north-1` (Qwen3 235B 2507), paid by the AWS
  account. Organizations' own keys stay on OpenRouter.
- **Images** are built by the `Deploy` workflow in GitHub Actions and pushed to ECR, tagged with
  their commit's SHA (never `latest`). The workflow runs on its own once CI has succeeded on a push
  to `main`, signs in to AWS through GitHub's OIDC (no AWS key is stored in GitHub), and its last
  step reaches the server over SSH. The server never builds.
- **Backups:** a dump of the `clavis` database every night at 03:00 UTC to an S3 bucket, kept 30
  days.
- **Monitoring:** AWS Budgets emails, a Route 53 health check on `https://clavis.wiki/healthz`, and
  every container's logs in CloudWatch Logs, kept 14 days.

## The values, and where each goes

Keep every value in a password manager as you create it. The domain is `clavis.wiki`, registered in
step 4; the env templates already carry it, and the contact address `privacy@clavis.wiki`.

| Value                                                               | Made in                             | Goes into                                                                                |
| ------------------------------------------------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------- |
| `CLAVIS_DOMAIN`                                                     | step 4                              | server `/opt/clavis/.env`                                                                |
| `BETTER_AUTH_URL` = `https://clavis.wiki`                           | step 4                              | `env/api.env` and `env/chat.env`                                                         |
| `LEGAL_CONTACT_EMAIL` = `privacy@clavis.wiki`                       | step 11                             | `env/web.env`                                                                            |
| `CLAVIS_REGISTRY` = `<account id>.dkr.ecr.eu-north-1.amazonaws.com` | step 12                             | `/opt/clavis/.env`                                                                       |
| `CLAVIS_BACKUP_BUCKET`                                              | step 12                             | `/opt/clavis/.env`                                                                       |
| `clavis-server` access key                                          | step 12                             | server `/root/.aws/credentials`                                                          |
| `AWS_DEPLOY_ROLE_ARN` (the `clavis-deploy` role)                    | step 12                             | GitHub, a repository variable                                                            |
| `BEDROCK_API_KEY`                                                   | step 13                             | `env/worker.env` and `env/chat.env`                                                      |
| `PLATFORM_LLM_INPUT_USD_PER_MTOK`, `…_OUTPUT_…`                     | step 14                             | `env/worker.env` and `env/chat.env`                                                      |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`                          | step 18                             | `env/api.env`                                                                            |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_BASE64`                    | step 19                             | `env/api.env`, `env/worker.env`, `env/chat.env`                                          |
| `GITHUB_APP_SLUG`                                                   | step 19                             | `env/api.env`                                                                            |
| `GITHUB_APP_PLATFORM_INSTALLATION_ID`                               | step 20                             | `env/api.env`                                                                            |
| `POSTGRES_PASSWORD`                                                 | step 21 (`openssl rand -hex 32`)    | `env/postgres.env`, and inside `DATABASE_URL_MIGRATIONS` in `env/migrate.env`            |
| `APP_USER_PASSWORD`                                                 | step 21 (`openssl rand -hex 32`)    | `env/postgres.env`, and inside `DATABASE_URL` in `env/api.env`, `worker.env`, `chat.env` |
| `BETTER_AUTH_SECRET`                                                | step 21 (`openssl rand -base64 32`) | `env/api.env` and `env/chat.env`, the same value                                         |
| `MASTER_KEY`                                                        | step 21 (`openssl rand -base64 32`) | `env/api.env`, `env/worker.env`, `env/chat.env`, the same value                          |
| the deploy SSH key                                                  | step 28                             | private half: GitHub secret `SERVER_SSH_KEY`; public half: the server's `deploy` user    |
| `SERVER_HOST` (the static IP)                                       | step 8                              | GitHub secret                                                                            |
| `SERVER_KNOWN_HOSTS`                                                | step 29                             | GitHub secret                                                                            |

`MASTER_KEY` matters most: without it, the Organizations' stored OpenRouter keys in any dump can
never be opened. A lost `BETTER_AUTH_SECRET` only signs everyone out.

## Part 1: the AWS account

Work in `eu-north-1` (Europe (Stockholm)) throughout, except where a step says otherwise.

1. **Check the account's plan** (Billing and Cost Management, Account). If it is on the Free plan,
   upgrade it to the Paid plan: the Free plan leaves some services out and closes the account after
   six months or when the credit runs out.
2. **Check the credits** (Billing and Cost Management, Credits): note what they cover and when
   they expire. They do not pay for the domain.

## Part 2: the domain

3. **The name** is `clavis.wiki`, chosen by the owner. Route 53 sells `.wiki`: it is on AWS's list
   of the top-level domains Route 53 registers (Generic top-level domains,
   <https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/registrar-tld-list.html>), for one to
   ten years. The list gives no price; the checkout shows it.
4. **Register it** in Route 53, Registered domains, Register domains, `clavis.wiki`, paid by card.
   Route 53 offers **no privacy protection for `.wiki`** (its entry in the same list says "Not
   supported"), so the contact details you give may be published in the domain's public
   registration record: give ones you accept seeing there. This is `CLAVIS_DOMAIN`.
5. **Create a free DNS zone** in Lightsail, Domains & DNS, Create DNS zone, for that domain, and note
   its four name servers.
6. **Point the domain at it:** Route 53, Registered domains, the domain, Edit name servers: replace
   them with the Lightsail zone's four. Route 53 created a hosted zone for the domain when you
   registered it; once the name servers are switched, delete that hosted zone (Route 53, Hosted
   zones) so it does not bill $0.50 a month.

## Part 3: the server

7. **Create the instance:** Lightsail, Create instance, Stockholm, Linux/Unix, OS only, Ubuntu (the
   newest LTS), the 8 GB / 2 vCPU / 160 GB bundle, named `clavis`. Keep the SSH key pair you choose
   or download: it is how you log in as `ubuntu`.
8. **Give it a static IP:** Networking, Create static IP, attached to `clavis`. This address is
   `SERVER_HOST`. A static IP costs nothing while it is attached.
9. **Open the firewall:** the instance, Networking, IPv4 firewall: keep SSH (TCP 22), add HTTP
   (TCP 80) and HTTPS (TCP 443), and optionally UDP 443 (HTTP/3). Nothing else. If IPv6 is on, set
   the same there. SSH stays open to everyone because GitHub's runners deploy over it; the server
   accepts keys only.
10. **Add the DNS records:** in the Lightsail DNS zone, two A records to the static IP: one for the
    domain itself (`@`) and one for `www`, which Caddy redirects to `https://clavis.wiki`. Wait
    until `nslookup clavis.wiki` and `nslookup www.clavis.wiki` answer with that address: Caddy
    cannot get the certificates before.
11. **Forward `privacy@clavis.wiki` to your own inbox.** The privacy and terms pages give that
    address, and neither Route 53 nor Lightsail handles mail. Use ImprovMX's free plan (one domain,
    25 aliases, 500 forwarded emails a day): sign up at <https://improvmx.com>, add the domain, and
    create the alias `privacy` forwarding to your own address. The destination stays in ImprovMX's
    dashboard, not in public DNS. Then add these records in the Lightsail DNS zone, for the domain
    itself (`@`):

    | Type | Value                                  | Priority |
    | ---- | -------------------------------------- | -------- |
    | MX   | `mx1.improvmx.com`                     | 10       |
    | MX   | `mx2.improvmx.com`                     | 20       |
    | TXT  | `v=spf1 include:spf.improvmx.com ~all` |          |

    ImprovMX's dashboard checks the records and shows the domain's own if they differ; it is the
    source of truth. Send a test mail to `privacy@clavis.wiki` once it shows them as valid.
    `privacy@clavis.wiki` is `LEGAL_CONTACT_EMAIL` (step 25).

    Not chosen: Forward Email's free plan keeps the forwarding destination in a public TXT record,
    which would publish your own address. Amazon SES does receive mail in `eu-north-1`, but it does
    not forward by itself: it needs a receipt rule that stores each message in S3 or publishes it to
    SNS, then code (a Lambda) that resends it through SES, from a verified domain outside SES's
    sandbox. That is several services to run for one inbox.

## Part 4: the registry, the bucket, the logs and the IAM users

12. **Open CloudShell** (the terminal icon in the console's top bar) in `eu-north-1`, upload
    `deploy/aws/server-policy.json`, `deploy-policy.json`, `github-oidc-trust.json`,
    `s3-lifecycle.json` and `ecr-lifecycle.json` from your checkout (Actions, Upload file), set
    `REPOSITORY` to the repository's `<owner>/<name>` on GitHub, and run:

    ```sh
    REPOSITORY=<owner>/<name>
    ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
    BUCKET=clavis-backups-$ACCOUNT_ID
    echo "CLAVIS_REGISTRY=$ACCOUNT_ID.dkr.ecr.eu-north-1.amazonaws.com"
    echo "CLAVIS_BACKUP_BUCKET=$BUCKET"

    # The two image repositories, each keeping its last 20 images. Tags are immutable: a commit's
    # SHA always names the same image, so a rollback gets exactly what ran before.
    for repository in clavis/api-service clavis/web-app; do
      aws ecr create-repository --repository-name "$repository" \
        --image-tag-mutability IMMUTABLE --image-scanning-configuration scanOnPush=true
      aws ecr put-lifecycle-policy --repository-name "$repository" \
        --lifecycle-policy-text file://ecr-lifecycle.json
    done

    # The private, encrypted bucket for the dumps, which deletes them after 30 days.
    aws s3api create-bucket --bucket "$BUCKET" \
      --create-bucket-configuration LocationConstraint=eu-north-1
    aws s3api put-public-access-block --bucket "$BUCKET" --public-access-block-configuration \
      BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
    aws s3api put-bucket-encryption --bucket "$BUCKET" --server-side-encryption-configuration \
      '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
    aws s3api put-bucket-lifecycle-configuration --bucket "$BUCKET" \
      --lifecycle-configuration file://s3-lifecycle.json

    # One log group per service, kept 14 days.
    for service in caddy postgres temporal migrate api worker chat web; do
      aws logs create-log-group --log-group-name "/clavis/$service"
      aws logs put-retention-policy --log-group-name "/clavis/$service" --retention-in-days 14
    done

    # The server's user: write the dumps and the logs, pull the images. Nothing else.
    sed -e "s/ACCOUNT_ID/$ACCOUNT_ID/g" -e "s/BACKUP_BUCKET/$BUCKET/g" server-policy.json > server.json
    aws iam create-user --user-name clavis-server
    aws iam put-user-policy --user-name clavis-server --policy-name clavis-server \
      --policy-document file://server.json

    # GitHub's OIDC provider, and the Deploy workflow's role: only this repository's `production`
    # environment may assume it, and it may only push and describe the images.
    aws iam create-open-id-connect-provider \
      --url https://token.actions.githubusercontent.com --client-id-list sts.amazonaws.com
    sed -e "s/ACCOUNT_ID/$ACCOUNT_ID/g" -e "s#GITHUB_REPOSITORY#$REPOSITORY#g" \
      github-oidc-trust.json > trust.json
    sed -e "s/ACCOUNT_ID/$ACCOUNT_ID/g" deploy-policy.json > deploy.json
    aws iam create-role --role-name clavis-deploy --assume-role-policy-document file://trust.json
    aws iam put-role-policy --role-name clavis-deploy --policy-name clavis-deploy \
      --policy-document file://deploy.json
    echo "AWS_DEPLOY_ROLE_ARN=$(aws iam get-role --role-name clavis-deploy --query Role.Arn --output text)"
    ```

    The role's trust policy names the environment, not a branch: when a job runs in an environment,
    GitHub's token says `repo:<owner>/<name>:environment:production` instead of the branch, and the
    environment itself admits `main` only (step 30). If the account already has GitHub's OIDC
    provider, the first `create-open-id-connect-provider` fails, harmlessly.

    Then create an access key for `clavis-server` in IAM, Users, `clavis-server`, Security
    credentials, Create access key ("Application running outside AWS"): a Lightsail instance cannot
    hold an IAM role. The secret is shown once: put it straight in your password manager; it goes on
    the server (step 26).

## Part 5: Bedrock

13. **Create Clavis's key:** Amazon Bedrock console in `eu-north-1`, API keys, Long-term API keys,
    Generate, with an expiry past the trial. Copy the key (shown once): it is `BEDROCK_API_KEY`.
    Keep it apart from any key used in development, so stopping one never stops the other. First
    check, in Model access, that Qwen3 235B A22B 2507 is enabled in `eu-north-1`.
14. **Read the price:** on <https://aws.amazon.com/bedrock/pricing/>, Qwen, the price of Qwen3 235B
    A22B 2507 in Europe (Stockholm), input and output per million tokens. They are
    `PLATFORM_LLM_INPUT_USD_PER_MTOK` and `PLATFORM_LLM_OUTPUT_USD_PER_MTOK`; the daily limits count
    spend at this price.

## Part 6: budgets and the health check

15. **A monthly budget for the account:** Billing and Cost Management, Budgets, Create budget,
    Customize, Cost budget, monthly, $100, with email alerts on actual cost at 25%, 50% and 75%
    ($25, $50, $75). Under the budget's advanced options, untick **Credits** (and **Refunds**): the
    budget then counts usage before the credit pays it, and fires while the credit is spent.
16. **A daily budget for Bedrock:** Create budget, Customize, Cost budget, **daily**, $10, filtered to
    Service = Amazon Bedrock, credits unticked as above, alerting on actual cost at 100%. Check in Cost
    Explorer (group by Service) that the development spend on Qwen shows under Amazon Bedrock; if it
    shows under another service name, filter on that one. Budgets refresh up to three times a day,
    so alerts can come hours late: the emergency stop is step 39.
17. **The health check:** Route 53, Health checks, Create health check: endpoint by domain name
    `clavis.wiki`, protocol HTTPS, port 443, path `/healthz`, standard interval, failure threshold 3.
    On the next page create an alarm that emails you through a new SNS topic (Route 53 creates it in
    `us-east-1`, where its health-check metrics live), and confirm the subscription email. It reports
    unhealthy until the first deploy is done.

## Part 7: the GitHub Apps

Both are created under your own GitHub account. "Clavis (local)" stays for development.

18. **The sign-in OAuth App:** <https://github.com/settings/developers>, New OAuth App: name
    `Clavis`, homepage `https://clavis.wiki`, callback `https://clavis.wiki/api/auth/callback/github`.
    Generate a client secret. The Client ID and the secret are `GITHUB_CLIENT_ID` and
    `GITHUB_CLIENT_SECRET`.
19. **The GitHub App:** <https://github.com/settings/apps/new>:
    - name `Clavis` (another if it is taken), homepage `https://clavis.wiki`;
    - Setup URL `https://clavis.wiki/api/github/setup`, with **Redirect on update** ticked;
    - no callback URL, and "Request user authorization (OAuth) during installation" unticked;
    - Webhook: **Active unticked**;
    - Repository permissions: **Contents: Read-only** (Metadata: Read-only comes with it);
    - Where can this GitHub App be installed: **Any account**.

    Create it. Its App ID is `GITHUB_APP_ID`; the last part of its public page's address
    (`https://github.com/apps/<slug>`) is `GITHUB_APP_SLUG`. Generate a private key, then encode the
    downloaded `.pem` on one line: `base64 -w0 <file>.pem` (macOS: `base64 -i <file>.pem`). That line
    is `GITHUB_APP_PRIVATE_KEY_BASE64`. Store the `.pem` in your password manager and delete the
    download.

20. **Install it on your own account** (the App's page, Install App, your account), choosing **Only
    select repositories** and one public repository: this installation reads public GitHub data for
    every Organization, so it is granted public repositories only. Its settings page's address ends
    in `/settings/installations/<number>`: that number is `GITHUB_APP_PLATFORM_INSTALLATION_ID`.

## Part 8: the secrets

21. On your machine, run `openssl rand -hex 32` twice (`POSTGRES_PASSWORD`, `APP_USER_PASSWORD`)
    and `openssl rand -base64 32` twice (`BETTER_AUTH_SECRET`, `MASTER_KEY`). Store all four.

## Part 9: the server's files

22. **Log in:** `ssh -i <your Lightsail key> ubuntu@<static IP>`.
23. **Install Docker Engine** with Docker's convenience script, then check it:

    ```sh
    curl -fsSL https://get.docker.com -o get-docker.sh
    less get-docker.sh          # read what it does
    sudo sh get-docker.sh
    docker compose version
    ```

24. **Add swap**, so a burst of memory slows the server down instead of killing a container:

    ```sh
    sudo fallocate -l 4G /swapfile && sudo chmod 600 /swapfile
    sudo mkswap /swapfile && sudo swapon /swapfile
    echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
    ```

25. **Copy the deploy files** from your checkout of `main` (on your machine):
    `scp -r deploy ubuntu@<static IP>:clavis-deploy`. Then, on the server:

    ```sh
    sudo install -d -m 755 /opt/clavis /opt/clavis/bin /opt/clavis/releases /opt/clavis/postgres/init
    sudo install -d -m 700 /opt/clavis/env
    sudo install -m 600 ~/clavis-deploy/server.env.example /opt/clavis/.env
    for name in postgres migrate api worker chat web; do
      sudo install -m 600 ~/clavis-deploy/env/$name.env.example /opt/clavis/env/$name.env
    done
    sudo install -m 644 ~/clavis-deploy/compose.yml ~/clavis-deploy/compose.aws.yml \
      ~/clavis-deploy/Caddyfile /opt/clavis/
    sudo install -m 755 ~/clavis-deploy/postgres/init/01-roles.sh /opt/clavis/postgres/init/
    sudo install -m 755 ~/clavis-deploy/bin/*.sh /opt/clavis/bin/
    ```

    Fill in every empty value, following the table above and each file's comments:
    `sudo nano /opt/clavis/.env`, then each of `/opt/clavis/env/*.env`. Leave `CLAVIS_IMAGE_TAG`
    empty: the deploy writes it. Leave `PLATFORM_LLM_MODEL` empty.

26. **The server's AWS user**, for the registry, the dumps and the logs:

    ```sh
    sudo install -d -m 700 /root/.aws
    sudo nano /root/.aws/credentials
    ```

    with `clavis-server`'s key:

    ```ini
    [default]
    aws_access_key_id = <clavis-server access key id>
    aws_secret_access_key = <clavis-server secret access key>
    ```

    then `sudo chmod 600 /root/.aws/credentials`.

27. **Let Docker sign the logs with it** (the `awslogs` driver runs in the Docker daemon):

    ```sh
    sudo install -d /etc/systemd/system/docker.service.d
    sudo install -m 644 ~/clavis-deploy/systemd/docker-aws-credentials.conf \
      /etc/systemd/system/docker.service.d/aws-credentials.conf
    sudo systemctl daemon-reload && sudo systemctl restart docker
    ```

28. **The `deploy` user,** which may run the deploy script and nothing else. On your machine, make
    its key: `ssh-keygen -t ed25519 -N "" -C clavis-deploy -f clavis-deploy`. On the server:

    ```sh
    sudo adduser --disabled-password --gecos "" deploy
    echo 'deploy ALL=(root) NOPASSWD: /opt/clavis/bin/clavis-deploy.sh' \
      | sudo tee /etc/sudoers.d/clavis-deploy
    sudo chmod 440 /etc/sudoers.d/clavis-deploy && sudo visudo -c
    sudo install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
    echo 'command="sudo -n /opt/clavis/bin/clavis-deploy.sh \"$SSH_ORIGINAL_COMMAND\"",restrict <the line in clavis-deploy.pub>' \
      | sudo tee /home/deploy/.ssh/authorized_keys
    sudo chown deploy:deploy /home/deploy/.ssh/authorized_keys
    sudo chmod 600 /home/deploy/.ssh/authorized_keys
    ```

    Check it from your machine: `ssh -i clavis-deploy deploy@<static IP> hello < /dev/null` must
    answer `deploy: expected one argument, the full 40-character commit SHA` and nothing else.

29. **The server's host key, for GitHub:** on your machine, `ssh-keyscan -t ed25519 <static IP>`.
    Compare its fingerprint (`ssh-keyscan -t ed25519 <static IP> | ssh-keygen -lf -`) with the
    server's own (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the server). The line it
    printed is `SERVER_KNOWN_HOSTS`.

## Part 10: GitHub

30. **The `production` environment:** the repository's Settings, Environments, New environment
    `production`:
    - no required reviewer: a deploy follows CI on `main` by itself;
    - Deployment branches and tags: Selected branches, `main`;
    - Environment secrets:
      - `SERVER_HOST`: the static IP;
      - `SERVER_SSH_KEY`: the whole private key file `clavis-deploy`;
      - `SERVER_KNOWN_HOSTS`: the line from step 29.

    Then, in the repository's Settings, Secrets and variables, Actions, Variables, add the
    **repository** variable `AWS_DEPLOY_ROLE_ARN`: the role's ARN from step 12. It is not
    secret, and only the `production` environment may assume the role; it is the repository's,
    not the environment's, because the workflow reads it to decide whether to deploy at all.

    Then delete `clavis-deploy` (the private key) from your machine, or keep it in your password
    manager. When the repository moves to its public home, create this environment and the
    variable again there.

## Part 11: the first deploy

31. **Run it:** once everything above is in place, Actions, Deploy, Run workflow, branch `main`,
    commit empty. From then on, every push to `main` deploys itself once CI has passed on it. The
    first run builds both images (about 10 minutes); later runs reuse the build cache, and a
    rollback to a commit already built skips the build.

    Until `AWS_DEPLOY_ROLE_ARN` and the three secrets are set, the Deploy workflow does nothing
    harmful: after CI on `main` it is skipped (with a notice naming what is missing when only a
    secret is), and a run by hand fails at once with one message naming every missing value. A fork
    of the public repository, which has none of them, never deploys.

32. **Read the log:** the last step prints each deploy step (`deploy: pulling the images`,
    `deploy: applying the migrations`, …), then `deploy: deployed <sha>` and the services' state. A
    failure names the step; what was running keeps running. On the server:
    `sudo /opt/clavis/bin/clavis-compose.sh ps` and
    `sudo /opt/clavis/bin/clavis-compose.sh logs --tail 100 <service>`, or the log group
    `/clavis/<service>` in CloudWatch Logs.
33. **Check Clavis's key:** the worker's and the chat service's logs start with
    `worker: Clavis's key on Amazon Bedrock (eu-north-1, qwen.qwen3-235b-a22b-2507-v1:0)` and
    `chat: …` the same. A missing or malformed Bedrock variable stops them at start, naming it.
34. **Take the first dump now** and check it reached the bucket:

    ```sh
    sudo systemctl start clavis-backup.service
    sudo journalctl -u clavis-backup.service -n 20
    systemctl list-timers clavis-backup.timer      # the next run, 03:00 UTC
    ```

35. **The live check,** with two GitHub accounts, on `https://clavis.wiki`:
    - sign in;
    - add a public repository and read its wiki;
    - browse and search `/wiki`;
    - ask a question;
    - invite the second account; add a private repository through the GitHub App, generate its
      wiki and ask about it, once on Clavis's key, and once on an Organization's own OpenRouter key
      if one is at hand.

    Then the restore drill (step 36), and the health check should show healthy.

## Part 12: restoring a dump

36. **The drill,** on the live server, into a scratch database. With your own AWS credentials (in
    CloudShell, say), list the dumps and make a link to one that works for 15 minutes:

    ```sh
    aws s3 ls s3://<bucket>/postgres/
    aws s3 presign s3://<bucket>/postgres/<file> --expires-in 900
    ```

    On the server (the quotes around the link matter):

    ```sh
    curl -fsS -o /tmp/restore.dump '<the presigned link>'
    C=/opt/clavis/bin/clavis-compose.sh
    sudo $C exec -T postgres createdb -U postgres clavis_restore_check
    sudo $C exec -T postgres pg_restore -U postgres -d clavis_restore_check --exit-on-error < /tmp/restore.dump
    for db in clavis clavis_restore_check; do
      sudo $C exec -T postgres psql -U postgres -d $db -tAc \
        'SELECT (SELECT count(*) FROM "user"), (SELECT count(*) FROM repos), (SELECT count(*) FROM wiki_pages), (SELECT count(*) FROM chat_messages)'
    done
    sudo $C exec -T postgres dropdb -U postgres clavis_restore_check
    rm /tmp/restore.dump
    ```

    The two rows of counts differ only by what was written since the dump.

37. **A full restore** (a new server, or a lost Postgres volume):
    1. Set the server up as in steps 7 to 10 and 22 to 29 with the same values (from your password
       manager); update `SERVER_HOST` and `SERVER_KNOWN_HOSTS` in GitHub, and the DNS record, if
       the address changed.
    2. Put the commit you will deploy in `CLAVIS_IMAGE_TAG` in `/opt/clavis/.env`, so compose can
       read its files, then start Postgres alone, which creates `app_user` and an empty `clavis`:
       `sudo /opt/clavis/bin/clavis-compose.sh up -d --wait postgres`.
    3. Fetch the dump as in step 36, then
       `sudo /opt/clavis/bin/clavis-compose.sh exec -T postgres pg_restore -U postgres -d clavis --exit-on-error < /tmp/restore.dump`.
    4. Run the Deploy workflow: it applies any newer migration, then starts everything else.
    5. Sign in and read a wiki. Temporal's state is not in the dump: a Generation that was running
       needs a Refresh. The repo cache fills again as repositories are read.

## Running it

- **Deploy a new version:** merge to `main`. When CI passes on it, the Deploy workflow builds and
  ships it. A CI run that finishes after a newer commit's is not deployed.
- **Roll back:** Actions, Deploy, Run workflow on `main`, with an earlier commit's full SHA. Its
  images are already in ECR, so it skips the build. Migrations are never rolled back, so they only
  ever add. The next merge to `main` deploys forward again.
- **Temporal's UI:** `ssh -L 8233:127.0.0.1:8233 ubuntu@<static IP>`, then <http://localhost:8233>.
- **Change a secret:** edit its env file, then recreate the containers that read it, for example
  `sudo /opt/clavis/bin/clavis-compose.sh up -d --force-recreate --no-deps worker chat`.
- **Logs:** CloudWatch Logs, the log groups `/clavis/<service>` (Logs Insights searches them all).

38. **Watch the spend:** Budgets' emails, and Cost Explorer filtered to Amazon Bedrock. Clavis's
    limits bound it at $5 a day for public wikis plus $6 a day per Organization on Clavis's key.
39. **The emergency stop** is disabling Clavis's Bedrock key: Bedrock console, API keys, the
    production key, Deactivate (or delete it). Every Generation and answer on Clavis's key then fails
    at once as a system failure; Organizations on their own key, and readers, are not affected. To
    turn it back on, create a new key (step 13), put it in `env/worker.env` and `env/chat.env`, and
    run `sudo /opt/clavis/bin/clavis-compose.sh up -d --force-recreate --no-deps worker chat`.
40. **Taking it down at the end of the trial:** take a last dump (step 34), then delete the instance
    and release its static IP in Lightsail (a static IP left unattached is billed). The bucket keeps
    its dumps for 30 days.

## Why SSH, not AWS Systems Manager

Systems Manager would let the workflow deploy without port 22, but a Lightsail instance joins it
only as a hybrid node: an activation, the agent, a service role, and the advanced tier for
sessions. Port 22 stays open for administration anyway. So the last step is SSH, with a key that
may run the deploy script and nothing else, and the server's pinned host key.

## Moving to ECS

The images, their ECR repositories, the SHA tags and the OIDC role do not depend on the server. A
move to ECS Fargate keeps them and replaces the workflow's last step, "Deploy on the server", with:
register a task definition per service on the new SHA, run `migrate` as a one-off task
(`node --import tsx scripts/migrate.ts`, which only reads `DATABASE_URL_MIGRATIONS`), then update
the services. The role gains `ecs:RegisterTaskDefinition`, `ecs:RunTask`, `ecs:UpdateService`,
`ecs:DescribeServices` and `iam:PassRole` on the task roles. The env templates become the task
definitions' environment and secrets, the nightly dump a scheduled task, and Caddy an Application
Load Balancer with its idle timeout raised above the answers' 180 seconds.
