const fs = require('fs');

function addExamples(collectionPath) {
  const data = JSON.parse(fs.readFileSync(collectionPath, 'utf8'));

  function traverse(items) {
    for (let item of items) {
      if (item.item) {
        traverse(item.item);
      } else {
        if (!item.response || item.response.length === 0) {
          // Add a dummy response
          let reqBody = '';
          if (item.request && item.request.body && item.request.body.raw) {
            reqBody = item.request.body.raw;
          }
          
          let responseBody = {
            status: "success",
            data: {
              message: "Success",
              // Try to echo back some fields if there was a request body
              ...(reqBody ? (() => {
                try {
                  return JSON.parse(reqBody);
                } catch(e) { return {}; }
              })() : {})
            }
          };

          item.response = [
            {
              name: "Successful Response",
              originalRequest: item.request,
              status: "OK",
              code: 200,
              _postman_previewlanguage: "json",
              header: [
                {
                  key: "Content-Type",
                  value: "application/json"
                }
              ],
              cookie: [],
              body: JSON.stringify(responseBody, null, 2)
            },
            {
              name: "Error Response",
              originalRequest: item.request,
              status: "Bad Request",
              code: 400,
              _postman_previewlanguage: "json",
              header: [
                {
                  key: "Content-Type",
                  value: "application/json"
                }
              ],
              cookie: [],
              body: JSON.stringify({
                status: "error",
                message: "Validation failed or resource not found"
              }, null, 2)
            }
          ];
        }
      }
    }
  }

  traverse(data.item);
  fs.writeFileSync(collectionPath, JSON.stringify(data, null, 2));
  console.log(`Updated ${collectionPath} with examples.`);
}

addExamples('docnity-partner-doctor.postman_collection.json');
addExamples('docnity-partner-nurse.postman_collection.json');
