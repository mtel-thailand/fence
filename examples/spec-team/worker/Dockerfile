FROM node:22-alpine
COPY package.json package-lock.json /opt/worker/
RUN cd /opt/worker && npm ci --omit=dev --ignore-scripts
