FROM python:3.12-slim

WORKDIR /app

COPY backend/requirements.txt ./requirements.txt
RUN pip install --no-cache-dir -r requirements.txt

COPY backend ./backend
COPY web-capacitor/www ./web-capacitor/www

ENV PORT=8080
ENV PAGER_DATA_DIR=/app/data
ENV PAGER_UPLOAD_DIR=/app/uploads

EXPOSE 8080

CMD ["uvicorn", "backend.main:app", "--host", "0.0.0.0", "--port", "8080"]
