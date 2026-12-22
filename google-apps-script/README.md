# Google Apps Script — 3D.Design

Este projeto contém o recetor de encomendas da 3D.Design. A versão atual suporta uploads faseados para o Google Drive através do protocolo resumível do Drive API, mantendo também as funções de email de orçamento e de atualização de estado.

## Publicação

1. Abre o projeto Google Apps Script associado ao URL guardado em GOOGLE_APPS_SCRIPT_URL no Render.
2. Substitui o conteúdo de Code.gs pelo ficheiro Code.gs deste diretório.
3. Em Definições do projeto, ativa a opção para mostrar o ficheiro de manifesto appsscript.json e substitui-o pelo manifesto deste diretório.
4. Confirma em Definições do projeto → Propriedades do script que existe a propriedade UPLOAD_SECRET com o mesmo valor que GOOGLE_APPS_SCRIPT_SECRET no Render. Não alteres nem partilhes esse valor.
5. Guarda o projeto. Executa uma função uma vez no editor para aceitar as permissões solicitadas (Drive, pedidos externos e envio de email).
6. Se o projeto Google Cloud associado pedir a ativação da Drive API, ativa Google Drive API nesse projeto.
7. Em Implementar → Gerir implementações, edita a implementação do tipo Aplicação Web, escolhe uma nova versão e mantém as mesmas opções de acesso que já utilizavas. Copia o URL apenas se tiver mudado.
8. O servidor Render só deve ser atualizado para esta versão depois de publicares o novo Apps Script.

## Como funciona o envio

- O servidor inicia uma sessão de upload para cada ficheiro.
- STL, GLB e fotografia são enviados em blocos de 256 KiB diretamente para sessões resumíveis do Google Drive.
- O servidor não cria um único JSON Base64 com todos os ficheiros e deixa de aplicar o limite conjunto artificial de 12 MB.
- No fim, o Apps Script cria o TXT e o PDF da encomenda e envia os emails de confirmação à administração e ao cliente.
- As ações de envio de orçamento e de alteração de estado continuam disponíveis.

## Compatibilidade

A ação antiga que envia todos os ficheiros num único JSON continua temporariamente disponível para permitir a transição. O caminho novo é o envio faseado: start_upload, upload_chunk e finalize_upload.
