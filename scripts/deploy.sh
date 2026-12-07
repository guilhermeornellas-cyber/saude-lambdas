#!/usr/bin/env bash
# Publica o zip de uma Lambda. O pacote passa de 50 MB (Chromium), então o upload vai via S3.
# Uso: DEPLOY_BUCKET=meu-bucket ./scripts/deploy.sh lote|individual
set -euo pipefail

name="${1:?informe lote ou individual}"
case "$name" in
  lote) fn="ombrellosolar-homolog-n8n-saude-lote" ;;
  individual) fn="ombrellosolar-homolog-n8n-saude-individual" ;;
  *) echo "Lambda desconhecida: $name" >&2; exit 1 ;;
esac
bucket="${DEPLOY_BUCKET:?defina DEPLOY_BUCKET com o bucket S3 de artefatos}"
key="lambdas/${fn}/$(date +%Y%m%d%H%M%S).zip"

aws s3 cp "dist/${name}.zip" "s3://${bucket}/${key}"
aws lambda update-function-code --function-name "$fn" --s3-bucket "$bucket" --s3-key "$key" \
  --query '{Funcao:FunctionName,Versao:Version,Tamanho:CodeSize}' --output table
