FROM node:20-alpine AS builder

WORKDIR /app

# Copy configuration and source files
COPY package.json package-lock.json* tsconfig.json ./
COPY index.ts ./

# Install dependencies and build
RUN npm install
RUN npm run build

FROM node:20-alpine

WORKDIR /app

# Copy built artifacts and manifest, then install production deps only
COPY --from=builder /app/dist ./dist
COPY package.json package-lock.json* ./
RUN npm install --omit=dev

# Expose port (default 3000)
EXPOSE 3000

# Environment variables: PORT, API_KEY, LOCALE
CMD ["npm", "start"]
