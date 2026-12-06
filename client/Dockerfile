# Allatone Connect — web client
# Step 1: Build
FROM node:22 AS build

WORKDIR /app

COPY package*.json ./
RUN npm install

COPY . .

# optional build-time settings (see README)
ARG VITE_API_URL
ARG VITE_HRMS_URL
ARG VITE_CONNECT_SETUP_URL
ENV VITE_API_URL=$VITE_API_URL
ENV VITE_HRMS_URL=$VITE_HRMS_URL
ENV VITE_CONNECT_SETUP_URL=$VITE_CONNECT_SETUP_URL

RUN npm run build

# Step 2: Serve
FROM nginx:alpine

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html

EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
