FROM oven/bun:1

WORKDIR /app
COPY index.ts .

# Expose port (mặc định 3000)
EXPOSE 3000

# Biến môi trường: PORT, API_KEY, LOCALE
CMD ["bun", "run", "index.ts"]
