# 3D.Design Image to 3D — versão inicial

Aplicação web responsiva para carregar uma imagem, pedir à Meshy AI um modelo 3D e pré-visualizar/descarregar GLB, STL e OBJ.

## Requisitos
- Node.js 20 ou superior
- Uma chave API Meshy (a geração consome créditos)

## Executar localmente
1. Instala Node.js: https://nodejs.org/
2. Abre esta pasta num terminal.
3. Executa `npm install`.
4. Copia `.env.example` para `.env`.
5. Coloca a tua chave em `MESHY_API_KEY` no `.env`.
6. Executa `npm start`.
7. Abre `http://localhost:3000`.

## Publicar na internet
Publica a pasta num serviço que suporte Node.js (por exemplo Render, Railway ou Fly.io). Define `MESHY_API_KEY` como variável de ambiente no serviço. Não coloques a chave no frontend nem num repositório público. Configura HTTPS e autenticação antes de disponibilizar a aplicação publicamente.

## Notas
- O servidor envia a imagem à API Meshy v2 como data URI; a chave fica no servidor.
- São pedidos GLB, STL e OBJ. O visualizador usa GLB; STL é o formato para abrir no Bambu Studio.
- A API Meshy escala STL/3MF para um máximo de 150 mm no maior eixo. Ajusta as dimensões no Bambu Studio para o tamanho final pretendido.
- Uma única imagem pode levar a IA a inventar partes que não aparecem na referência. Confirma sempre o modelo e a sua capacidade de impressão antes de vender ou imprimir.
- Esta é uma versão inicial: ainda não inclui contas de utilizador, histórico persistente, armazenamento próprio nem pagamentos.
