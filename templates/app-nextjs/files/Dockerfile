# Generated from plexus-ms/tooling, templates/app-nextjs.
# The app's image, the one directory its build leaves copied in as it is (PLX-App/Dockerfile), from the app's directory, which .dockerignore narrows to that directory; by hand, on Linux x64 at the repo root: `mise build <app>`, then `docker build --build-arg APP=<app> -f apps/<app>/Dockerfile apps/<app>`.
FROM node:24-slim@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c
ARG APP
COPY --chown=node:node .next/standalone /repo
WORKDIR /repo/apps/${APP}
USER node
EXPOSE 3000
ENV NODE_ENV=production
ENV HOSTNAME=0.0.0.0
ENTRYPOINT ["node", "server.js"]
