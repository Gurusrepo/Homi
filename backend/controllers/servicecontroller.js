const initializedb = require("../database/database");


const getCategories = async (request, response) => {
    try {
        const db = await initializedb();

        const categoryquery = `
            SELECT category_id, category_name
            FROM service_categories
            WHERE is_active = 1
            ORDER BY category_id;
        `;

        const categories = await db.all(categoryquery);

        return response.status(200).json(categories);
    } catch (error) {
        console.error("Error fetching categories:", error.message);
        return response.status(500).json({
            error: "Internal server error"
        });
    }
};


const getServiceOfCategory =  async(request, response) => {
    try {
        const db = await initializedb();
        const category_id = Number(request.params.categoryId); 
        //cuz of below check we assign the request.params to Number

        if (!Number.isInteger(category_id) || category_id <= 0) {
            return response.status(400).json({error: "Invalid category ID"});
        }

        const serviceQuery = `
                              SELECT  service_id, service_name, base_price , description
                              FROM services 
                              WHERE category_id = ? and is_active = 1 
                              ORDER BY  service_name `
        
        const services = await db.all(serviceQuery, [category_id]) 

        return response.status(200).json(services) 
    }
    catch(err){
        console.error(err.message)

        return response.status(500).json({
            error: "Internal server error"
        });
    }
}


const searchServices = async (request, response) => {
    try {
        const db = await initializedb();

        const searchQuery = request.query.q;

        // Validate search input
        if (typeof searchQuery !== "string" || !searchQuery.trim()) {
            return response.status(400).json({
                error: "Search query is required"
            });
        }

        // Convert query into individual words
        const searchTerms = searchQuery.trim().toLowerCase().split(/\s+/);

        // Search each word across service name, description and category
        const searchConditions = searchTerms.map(() => `
            (
                LOWER(s.service_name) LIKE ?
                OR LOWER(s.description) LIKE ?
                OR LOWER(sc.category_name) LIKE ?
            )
        `).join(" OR ");

        const searchQuerySQL = `
            SELECT
                s.service_id,
                s.service_name,
                s.description,
                s.base_price,
                s.category_id,
                sc.category_name
            FROM services s
            INNER JOIN service_categories sc
                ON s.category_id = sc.category_id
            WHERE
                s.is_active = 1
                AND sc.is_active = 1
                AND (${searchConditions})
            ORDER BY s.service_name
            LIMIT 10;
        `;

        // Prepare values for parameterized SQL query
        const searchParams = [];

        for (const term of searchTerms) {
            const keyword = `%${term}%`;

            searchParams.push(keyword, keyword, keyword);
        }

        const services = await db.all(searchQuerySQL, searchParams);

        return response.status(200).json(services);

    } catch (error) {
        console.error("Error searching services:", error.message);

        return response.status(500).json({
            error: "Internal server error"
        });
    }
};



module.exports = { getCategories , getServiceOfCategory, searchServices};
